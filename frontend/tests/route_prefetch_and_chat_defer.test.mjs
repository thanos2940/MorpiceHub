import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createServer } from "vite";

// Regression tests for:
// 1. Parallel pathname-matched route chunk prefetch during AuthProvider loading.
// 2. Deferred hidden ChatPage mount on signed-in non-chat deep links + sign-out reset.
// 3. Active-gated one-time initial API effects in ChatPage.

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

globalThis.window ??= globalThis;
const { resolveRouteChunkKey, prefetchRouteChunk } = await server.ssrLoadModule(
  "./src/App.tsx",
);
test.after(() => server.close());

test("resolveRouteChunkKey maps all supported routes including /guides/:guideId and trailing slashes", () => {
  assert.equal(resolveRouteChunkKey("/"), "chat");
  assert.equal(resolveRouteChunkKey(""), "chat");
  assert.equal(resolveRouteChunkKey("/login"), "login");
  assert.equal(resolveRouteChunkKey("/login/"), "login");
  assert.equal(resolveRouteChunkKey("/requests"), "requests");
  assert.equal(resolveRouteChunkKey("/requests/"), "requests");
  assert.equal(resolveRouteChunkKey("/subtitles"), "subtitles");
  assert.equal(resolveRouteChunkKey("/account"), "account");
  assert.equal(resolveRouteChunkKey("/status"), "status");
  assert.equal(resolveRouteChunkKey("/admin"), "admin");
  assert.equal(resolveRouteChunkKey("/guides"), "guides");
  assert.equal(resolveRouteChunkKey("/guides/"), "guides");
  assert.equal(resolveRouteChunkKey("/guides/apple-tv"), "guides");
  assert.equal(resolveRouteChunkKey("/guides/plex-setup/ios"), "guides");

  // Unknown routes and callback paths should not speculatively fetch a wrong chunk.
  assert.equal(resolveRouteChunkKey("/unknown"), null);
  assert.equal(resolveRouteChunkKey("/auth/callback"), null);
});

test("prefetchRouteChunk invokes only the matched lazy loader and swallows rejections", async () => {
  const called = [];
  const prefetchers = {
    chat: async () => {
      called.push("chat");
      return "chat-mod";
    },
    requests: async () => {
      called.push("requests");
      return "requests-mod";
    },
    guides: async () => {
      called.push("guides");
      throw new Error("offline");
    },
  };

  const reqResult = await prefetchRouteChunk("/requests", prefetchers);
  assert.equal(reqResult, "requests-mod");
  assert.deepEqual(called, ["requests"]);

  // Offline / network errors during speculative prefetch must not reject unhandled.
  const guideResult = await prefetchRouteChunk("/guides/tvos", prefetchers);
  assert.equal(guideResult, undefined);
  assert.deepEqual(called, ["requests", "guides"]);

  // Unknown paths return null without invoking any loader.
  assert.equal(prefetchRouteChunk("/does-not-exist", prefetchers), null);
  assert.deepEqual(called, ["requests", "guides"]);
});

test("App.tsx wires parallel auth-loading prefetch and deferred ChatPage mount with sign-out reset", () => {
  const appSrc = fs.readFileSync("./src/App.tsx", "utf-8");

  // Keep React.lazy(() => import(...)) declarations intact for verify-chunks.mjs.
  for (const page of [
    "Chat",
    "Login",
    "Requests",
    "Subtitles",
    "Guides",
    "Status",
    "Admin",
    "Account",
  ]) {
    assert.match(
      appSrc,
      new RegExp(`lazy\\(\\s*\\(\\)\\s*=>\\s*import\\(\\s*["']\\./pages/${page}["']\\s*\\)\\s*\\)`),
      `App.tsx must keep lazy(() => import("./pages/${page}"))`,
    );
  }

  // Trigger prefetchRouteChunk while auth is loading.
  assert.match(
    appSrc,
    /useEffect\(\(\)\s*=>\s*\{\s*if\s*\(!loading\)\s*return;\s*void\s+prefetchRouteChunk\(location\.pathname\);\s*\},\s*\[loading,\s*location\.pathname\]\)/,
    "App.tsx must prefetch the matched route chunk while loading === true",
  );

  // Track hasVisitedChat initialized from location.pathname === "/" and reset on sign-out.
  assert.match(
    appSrc,
    /useState\(\s*\(\)\s*=>\s*location\.pathname\s*===\s*["']\/["'],?\s*\)/,
    "hasVisitedChat must initialize to true only when location.pathname === '/'",
  );
  assert.match(
    appSrc,
    /if\s*\(!user\)\s*\{\s*setHasVisitedChat\(false\);\s*return;\s*\}/,
    "hasVisitedChat must reset to false whenever user becomes null",
  );
  assert.match(
    appSrc,
    /const\s+shouldMountChat\s*=\s*hasVisitedChat\s*\|\|\s*onChat;/,
    "shouldMountChat must combine hasVisitedChat and onChat",
  );
  assert.match(
    appSrc,
    /\{shouldMountChat\s*&&\s*\(\s*<div\s+className=\{\s*onChat\s*\?[\s\S]*?<ChatPage\s+active=\{onChat\}\s*\/>/,
    "ChatPage must only mount inside its persistent hidden wrapper when shouldMountChat is true",
  );
});

test("Chat.tsx gates loadHistory and playbackCheckup/myEscalations behind active with one-time guards", () => {
  const chatSrc = fs.readFileSync("./src/pages/Chat.tsx", "utf-8");

  assert.match(
    chatSrc,
    /const\s+hasLoadedHistoryRef\s*=\s*useRef\(false\);\s*useEffect\(\(\)\s*=>\s*\{\s*if\s*\(!active\s*\|\|\s*hasLoadedHistoryRef\.current\)\s*return;\s*hasLoadedHistoryRef\.current\s*=\s*true;\s*void\s+loadHistory\(\);\s*\},\s*\[active,\s*loadHistory\]\);/,
    "loadHistory effect must be gated by active with a one-time ref guard",
  );

  assert.match(
    chatSrc,
    /const\s+hasLoadedAlertsRef\s*=\s*useRef\(false\);\s*useEffect\(\(\)\s*=>\s*\{\s*if\s*\(!active\s*\|\|\s*hasLoadedAlertsRef\.current\)\s*return;\s*hasLoadedAlertsRef\.current\s*=\s*true;\s*void\s+Promise\.allSettled\(\[api\.playbackCheckup\(\),\s*api\.myEscalations\(\)\]\)/,
    "playbackCheckup/myEscalations effect must be gated by active with a one-time ref guard",
  );
});

test("Lifecycle simulation: cold /requests deep link defers ChatPage, visiting / mounts once, tab switch preserves mount, sign-out resets", async () => {
  // Simulate App session state machine and ChatPage one-time active-gated effects.
  let user = null;
  let loading = true;
  let pathname = "/requests";
  let hasVisitedChat = pathname === "/";

  const prefetched = [];
  const apiCalls = { conversations: 0, playbackCheckup: 0, myEscalations: 0 };
  let chatMounted = false;
  let chatHasLoadedHistory = false;
  let chatHasLoadedAlerts = false;

  const prefetchers = {
    chat: async () => prefetched.push("chat"),
    requests: async () => prefetched.push("requests"),
    login: async () => prefetched.push("login"),
  };

  function runAppCycle() {
    const onChat = pathname === "/";
    if (loading) {
      void prefetchRouteChunk(pathname, prefetchers);
      return;
    }
    if (!user) {
      hasVisitedChat = false;
      chatMounted = false;
      chatHasLoadedHistory = false;
      chatHasLoadedAlerts = false;
      return;
    }
    if (onChat) hasVisitedChat = true;
    const shouldMountChat = hasVisitedChat || onChat;
    if (shouldMountChat) {
      chatMounted = true;
      if (onChat && !chatHasLoadedHistory) {
        chatHasLoadedHistory = true;
        apiCalls.conversations++;
      }
      if (onChat && !chatHasLoadedAlerts) {
        chatHasLoadedAlerts = true;
        apiCalls.playbackCheckup++;
        apiCalls.myEscalations++;
      }
    }
  }

  // 1. Cold load at /requests while /api/auth/me is in flight.
  runAppCycle();
  assert.deepEqual(prefetched, ["requests"], "Only Requests chunk prefetches on cold /requests");
  assert.equal(chatMounted, false);

  // 2. Auth resolves for signed-in user on /requests.
  user = { id: 1, role: "user" };
  loading = false;
  runAppCycle();
  assert.equal(chatMounted, false, "ChatPage must NOT mount on cold /requests deep link");
  assert.deepEqual(apiCalls, { conversations: 0, playbackCheckup: 0, myEscalations: 0 });

  // 3. User navigates to / for the first time.
  pathname = "/";
  runAppCycle();
  assert.equal(chatMounted, true, "ChatPage mounts on first visit to /");
  assert.equal(hasVisitedChat, true);
  assert.deepEqual(apiCalls, { conversations: 1, playbackCheckup: 1, myEscalations: 1 });

  // 4. User switches away to /requests and back to /: ChatPage stays mounted and APIs do not re-fire.
  pathname = "/requests";
  runAppCycle();
  assert.equal(chatMounted, true, "ChatPage stays mounted in hidden wrapper after visiting /");
  pathname = "/";
  runAppCycle();
  assert.deepEqual(
    apiCalls,
    { conversations: 1, playbackCheckup: 1, myEscalations: 1 },
    "Returning to / must not re-fire one-time mount APIs",
  );

  // 5. User signs out, then signs back in on /requests: hasVisitedChat must have reset.
  user = null;
  pathname = "/account";
  runAppCycle();
  assert.equal(hasVisitedChat, false, "Sign-out must reset hasVisitedChat");
  assert.equal(chatMounted, false);

  user = { id: 2, role: "user" };
  pathname = "/requests";
  runAppCycle();
  assert.equal(chatMounted, false, "Later sign-in on /requests must not mount a stale hidden ChatPage");
  assert.deepEqual(apiCalls, { conversations: 1, playbackCheckup: 1, myEscalations: 1 });
});
