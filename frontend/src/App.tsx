import { Suspense, lazy } from "react";
import { MotionConfig } from "framer-motion";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";

import { useAuth } from "./auth";
import { Ambient } from "./components/Ambient";
import ErrorBoundary from "./components/ErrorBoundary";
import Layout, { BrandMark } from "./components/Layout";
import { Spinner } from "./components/Icons";
import { loadNamespaces } from "./i18n";
// Split off route pages so signed-out visitors on /login or /guides never
// download ChatPage, and signed-in users never download LoginPage, Guides,
// or owner-only dashboards on initial load.
const ChatPage = lazy(() => import("./pages/Chat"));
const LoginPage = lazy(() => import("./pages/Login"));
const RequestsPage = lazy(() =>
  Promise.all([import("./pages/Requests"), loadNamespaces(["requests"])]).then(([mod]) => mod),
);
const SubtitlesPage = lazy(() =>
  Promise.all([import("./pages/Subtitles"), loadNamespaces(["subtitles"])]).then(([mod]) => mod),
);
const GuidesPage = lazy(() =>
  Promise.all([import("./pages/Guides"), loadNamespaces(["guides"])]).then(([mod]) => mod),
);
const StatusPage = lazy(() =>
  Promise.all([import("./pages/Status"), loadNamespaces(["status", "admin"])]).then(([mod]) => mod),
);
const AdminPage = lazy(() =>
  Promise.all([import("./pages/Admin"), loadNamespaces(["admin", "status"])]).then(([mod]) => mod),
);
const AccountPage = lazy(() =>
  Promise.all([import("./pages/Account"), loadNamespaces(["account"])]).then(([mod]) => mod),
);

function RouteFallback() {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-10">
      <Spinner className="h-6 w-6 text-label-3" />
    </div>
  );
}

export default function App() {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    // Same mark, size and place as the launch image and the boot screen in
    // index.html, so starting the app reads as one continuous picture. The
    // spinner hangs below it without moving it off centre.
    return (
      <MotionConfig reducedMotion="user">
        <div className="relative flex h-full items-center justify-center bg-canvas">
          <BrandMark size={72} />
          <Spinner className="absolute left-1/2 top-[calc(50%+68px)] h-5 w-5 -translate-x-1/2 text-label-3" />
        </div>
      </MotionConfig>
    );
  }

  if (!user) {
    return (
      <MotionConfig reducedMotion="user">
        {/* Signed-out screens have no shell, so they bring their own scroller
            (the document itself never scrolls — see index.css). */}
        <div className="relative h-full overflow-hidden bg-canvas">
          <Ambient />
          <div className="relative z-[1] h-full overflow-y-auto overflow-x-hidden overscroll-contain">
          <ErrorBoundary resetKey={location.pathname}>
            <Suspense fallback={<RouteFallback />}>
              <Routes>
                {/* Guides stay readable signed-out: someone who can't get Plex
                    working yet still needs the setup guide. */}
                <Route path="/guides" element={<GuidesPage />} />
                <Route path="/guides/:guideId" element={<GuidesPage />} />
                <Route path="*" element={<LoginPage />} />
              </Routes>
            </Suspense>
          </ErrorBoundary>
          </div>
        </div>
      </MotionConfig>
    );
  }

  // The chat stays mounted while other tabs are open, as a native tab bar
  // keeps each tab's state: glancing at Requests mid-conversation used to
  // throw the conversation away, and an answer still streaming was lost.
  const onChat = location.pathname === "/";
  const section = location.pathname.split("/")[1] ?? "";

  return (
    <MotionConfig reducedMotion="user">
      <Layout>
      <div className={onChat ? "flex min-h-0 flex-1 flex-col animate-page-in" : "hidden"}>
        <ErrorBoundary resetKey={location.pathname}>
          <Suspense fallback={<RouteFallback />}>
            <ChatPage active={onChat} />
          </Suspense>
        </ErrorBoundary>
      </div>

      {!onChat && (
        <ErrorBoundary resetKey={location.pathname}>
          <Suspense fallback={<RouteFallback />}>
            {/* Keyed by section, not full path: moving within Guides keeps
                its own state and animates its own steps. */}
            <div key={section} className="flex min-h-full flex-col animate-page-in">
              <Routes>
                <Route path="/requests" element={<RequestsPage />} />
                <Route path="/subtitles" element={<SubtitlesPage />} />
                <Route path="/account" element={<AccountPage />} />
                {/* Owner-only: for everyone else this page was a "server is
                    fine" banner plus their own stream and downloads, which
                    they already have on the chat landing and under Requests. */}
                <Route
                  path="/status"
                  element={user.role === "admin" ? <StatusPage /> : <Navigate to="/" replace />}
                />
                <Route path="/guides" element={<GuidesPage />} />
                <Route path="/guides/:guideId" element={<GuidesPage />} />
                <Route
                  path="/admin"
                  element={user.role === "admin" ? <AdminPage /> : <Navigate to="/" replace />}
                />
                {/* The Plex redirect lands here; the login page already claimed
                    the session, so send them to the chat. */}
                <Route path="/auth/callback" element={<Navigate to="/" replace />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </div>
          </Suspense>
        </ErrorBoundary>
      )}
      </Layout>
    </MotionConfig>
  );
}
