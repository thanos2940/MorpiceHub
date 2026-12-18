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
const { SIGNED_IN_HINT_KEY, hasSignedInHint, setSignedInHint } = await server.ssrLoadModule(
  "./src/auth.tsx",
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
  assert.equal(resolveRouteChunkKey("/status"), "admin");
  assert.equal(resolveRouteChunkKey("/admin"), "admin");
  assert.equal(resolveRouteChunkKey("/guides"), "guides");
  assert.equal(resolveRouteChunkKey("/guides/"), "guides");
  assert.equal(resolveRouteChunkKey("/guides/apple-tv"), "guides");
  assert.equal(resolveRouteChunkKey("/guides/plex-setup/ios"), "guides");

  // Unknown routes and callback paths should not speculatively fetch a wrong chunk.
  assert.equal(resolveRouteChunkKey("/unknown"), null);
  assert.equal(resolveRouteChunkKey("/auth/callback"), null);
});

test("hasSignedInHint / setSignedInHint store only a boolean flag and tolerate storage errors", () => {
  const prevStorage = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      store.set(k, String(v));
    },
    removeItem: (k) => {
      store.delete(k);
    },
  };
  try {
    assert.equal(hasSignedInHint(), false);
    setSignedInHint(true);
    assert.equal(store.get(SIGNED_IN_HINT_KEY), "1");
    assert.equal(hasSignedInHint(), true);
    setSignedInHint(false);
    assert.equal(store.has(SIGNED_IN_HINT_KEY), false);
    assert.equal(hasSignedInHint(), false);

    // Private-mode / blocked localStorage errors must be swallowed silently.
    globalThis.localStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    assert.equal(hasSignedInHint(), false);
    assert.doesNotThrow(() => setSignedInHint(true));
    assert.doesNotThrow(() => setSignedInHint(false));
  } finally {
    if (prevStorage === undefined) {
      delete globalThis.localStorage;
    } else {
      globalThis.localStorage = prevStorage;
    }
  }
});

test("prefetchRouteChunk gates authenticated routes behind signed-in hint and skips Chat when signed out", async () => {
  const called = [];
  const prefetchers = {
    chat: async () => {
      called.push("chat");
      return "chat-mod";
    },
    login: async () => {
      called.push("login");
      return "login-mod";
    },
    requests: async () => {
      called.push("requests");
      return "requests-mod";
    },
    subtitles: async () => {
      called.push("subtitles");
      return "subtitles-mod";
    },
    account: async () => {
      called.push("account");
      return "account-mod";
    },
    status: async () => {
      called.push("status");
      return "status-mod";
    },
    admin: async () => {
      called.push("admin");
      return "admin-mod";
    },
    guides: async () => {
      called.push("guides");
      throw new Error("offline");
    },
  };

  // Signed-out (signedInHint === false):
  // - "/" must NOT prefetch Chat; it prefetches Login instead.
  const rootSignedOut = await prefetchRouteChunk("/", prefetchers, false);
  assert.equal(rootSignedOut, "login-mod");
  assert.deepEqual(called, ["login"]);

  // - Other authenticated routes must NOT prefetch when signed out.
  for (const path of ["/requests", "/subtitles", "/account", "/status", "/admin"]) {
    assert.equal(prefetchRouteChunk(path, prefetchers, false), null);
  }
  assert.deepEqual(called, ["login"]);

  // - Public routes (/login, /guides, /guides/*) prefetch unconditionally, swallowing errors.
  const guideResult = await prefetchRouteChunk("/guides/tvos", prefetchers, false);
  assert.equal(guideResult, undefined);
  await prefetchRouteChunk("/login", prefetchers, false);
  assert.deepEqual(called, ["login", "guides", "login"]);

  // Signed-in (signedInHint === true):
  // - Authenticated routes prefetch their matched chunk.
  const chatResult = await prefetchRouteChunk("/", prefetchers, true);
  assert.equal(chatResult, "chat-mod");
  const reqResult = await prefetchRouteChunk("/requests", prefetchers, true);
  assert.equal(reqResult, "requests-mod");
  assert.deepEqual(called, ["login", "guides", "login", "chat", "requests"]);

  // Unknown paths return null without invoking any loader.
  assert.equal(prefetchRouteChunk("/does-not-exist", prefetchers, true), null);
  assert.deepEqual(called, ["login", "guides", "login", "chat", "requests"]);

  // Signed-in hint prefetches Layout in parallel with the matched route chunk;
  // signed-out visits never prefetch Layout.
  const layoutCalls = [];
  const withLayout = {
    ...prefetchers,
    layout: async () => {
      layoutCalls.push("layout");
      return "layout-mod";
    },
  };
  await prefetchRouteChunk("/login", withLayout, false);
  await prefetchRouteChunk("/guides", withLayout, false);
  await prefetchRouteChunk("/", withLayout, false);
  assert.deepEqual(layoutCalls, [], "signed-out visits must not prefetch Layout");

  await prefetchRouteChunk("/", withLayout, true);
  assert.deepEqual(layoutCalls, ["layout"], "signed-in visit to / must prefetch Layout in parallel");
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

  // AuthProvider must set the signed-in hint on api.me() and clear it on 401 and signOut().
  const authSrc = fs.readFileSync("./src/auth.tsx", "utf-8");
  assert.match(authSrc, /setSignedInHint\(true\)/, "auth.tsx must set signed-in hint on api.me()");
  assert.match(
    authSrc,
    /error\.status\s*===\s*401[\s\S]*?setSignedInHint\(false\)/,
    "auth.tsx must clear signed-in hint on HTTP 401",
  );
  assert.match(
    authSrc,
    /clearApiCache\(\);\s*setSignedInHint\(false\);/,
    "auth.tsx must clear signed-in hint on signOut()",
  );
});

test("Chat.tsx and built Chat-*.js have no static edge to interaction-only sub-chunks", () => {
  const chatSrc = fs.readFileSync("./src/pages/Chat.tsx", "utf-8");
  for (const specifier of [
    "../components/Toast",
    "../components/Sheet",
    "../components/Skeleton",
    "../components/ChatThreadSkeleton",
    "../components/ChatHistorySheet",
    "../components/PWAInstallPrompt",
    "../components/PWAInstallModal",
    "../utils/media",
    "../utils/statusMappers",
  ]) {
    const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.doesNotMatch(
      chatSrc,
      new RegExp(`^\\s*import\\s+(?!type\\b)[^;]*from\\s+["']${escaped}["']`, "m"),
      `Chat.tsx must not statically import ${specifier}`,
    );
  }

  // When dist/assets exists (after npm run build), verify Chat-*.js has no static chunk edge.
  if (fs.existsSync("./dist/assets")) {
    const files = fs.readdirSync("./dist/assets");
    const chatChunk = files.find((f) => /^Chat-[^.]+\.js$/.test(f));
    if (chatChunk) {
      const chatCode = fs.readFileSync(`./dist/assets/${chatChunk}`, "utf-8");
      for (const forbidden of [
        "Sheet",
        "useModalDialog",
        "Skeleton",
        "Toast",
        "PWAInstallPrompt",
        "PWAInstallModal",
        "ChatHistorySheet",
        "ChatThreadSkeleton",
        "media",
        "statusMappers",
      ]) {
        const target = files.find((f) => new RegExp(`^${forbidden}-[^.]+\\.js$`).test(f));
        if (!target) continue;
        const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        assert.doesNotMatch(
          chatCode,
          new RegExp(`(?:from\\s*|\\bimport\\s*)["']\\./${escaped}["']`),
          `${chatChunk} must not statically import ${target}`,
        );
      }
    }
  }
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

  function runAppCycle(signedInHint = true) {
    const onChat = pathname === "/";
    if (loading) {
      void prefetchRouteChunk(pathname, prefetchers, signedInHint);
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
