import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

// Minimal DOM/browser stubs for Vite SSR loading of Chat.tsx in Node
globalThis.window = globalThis;
globalThis.window.addEventListener = globalThis.window.addEventListener ?? (() => {});
globalThis.window.removeEventListener = globalThis.window.removeEventListener ?? (() => {});
globalThis.window.matchMedia =
  globalThis.window.matchMedia ??
  (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
globalThis.document = globalThis.document ?? {
  hidden: false,
  visibilityState: "visible",
  documentElement: { lang: "en" },
  querySelector() {
    return null;
  },
  addEventListener() {},
  removeEventListener() {},
};

let viteServer;
let reconcileAttachedStream;

before(async () => {
  viteServer = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  const chatMod = await viteServer.ssrLoadModule("/src/pages/Chat.tsx");
  reconcileAttachedStream = chatMod.reconcileAttachedStream;
});

after(async () => {
  await viteServer?.close();
});

function makeSession(overrides = {}) {
  return {
    session_key: "sess-1",
    title: "Dune: Part Two",
    user: "alex",
    player: "Apple TV",
    state: "playing",
    progress_percent: 42,
    diagnosis: {
      is_transcoding: false,
      summary: "Direct Play",
      reasons: [],
    },
    ...overrides,
  };
}

describe("reconcileAttachedStream", () => {
  it("clears attachedStream and resets userDetached when playback stops", () => {
    const prev = makeSession({ session_key: "sess-1", title: "Dune" });

    assert.deepEqual(
      reconcileAttachedStream(prev, [], {
        userDetached: false,
        isExternalHandoff: false,
      }),
      { nextAttachedStream: null, nextUserDetached: false },
    );

    assert.deepEqual(
      reconcileAttachedStream(null, [], {
        userDetached: true,
        isExternalHandoff: false,
      }),
      { nextAttachedStream: null, nextUserDetached: false },
    );
  });

  it("refreshes the attached stream when the same session_key is still active", () => {
    const prev = makeSession({ session_key: "sess-1", progress_percent: 20 });
    const updated = makeSession({ session_key: "sess-1", progress_percent: 55 });
    const other = makeSession({ session_key: "sess-2", title: "Oppenheimer" });

    const result = reconcileAttachedStream(prev, [other, updated], {
      userDetached: false,
      isExternalHandoff: false,
    });

    assert.equal(result.nextAttachedStream, updated);
    assert.equal(result.nextUserDetached, false);
  });

  it("replaces prev with firstSession when prev.session_key is absent and not manually detached", () => {
    const ended = makeSession({ session_key: "sess-old", title: "Old Movie" });
    const current = makeSession({ session_key: "sess-new", title: "New Episode" });

    const result = reconcileAttachedStream(ended, [current], {
      userDetached: false,
      isExternalHandoff: false,
    });

    assert.equal(result.nextAttachedStream, current);
    assert.equal(result.nextUserDetached, false);
  });

  it("preserves manual detach while sessions are active, then allows re-attach after playback stops", () => {
    const current = makeSession({ session_key: "sess-1", title: "Interstellar" });
    const switched = makeSession({ session_key: "sess-2", title: "Arrival" });

    const whileDetached = reconcileAttachedStream(null, [current], {
      userDetached: true,
      isExternalHandoff: false,
    });
    assert.deepEqual(whileDetached, {
      nextAttachedStream: null,
      nextUserDetached: true,
    });

    const switchedWhileDetached = reconcileAttachedStream(current, [switched], {
      userDetached: true,
      isExternalHandoff: false,
    });
    assert.deepEqual(switchedWhileDetached, {
      nextAttachedStream: null,
      nextUserDetached: true,
    });

    const afterStop = reconcileAttachedStream(null, [], {
      userDetached: true,
      isExternalHandoff: false,
    });
    assert.deepEqual(afterStop, {
      nextAttachedStream: null,
      nextUserDetached: false,
    });

    const newPlayback = reconcileAttachedStream(afterStop.nextAttachedStream, [switched], {
      userDetached: afterStop.nextUserDetached,
      isExternalHandoff: false,
    });
    assert.equal(newPlayback.nextAttachedStream, switched);
    assert.equal(newPlayback.nextUserDetached, false);
  });

  it("preserves external admin stream handoffs across empty and personal-session polls", () => {
    const handedOff = makeSession({
      session_key: "other-user-sess",
      user: "maria",
      title: "Severance",
    });
    const adminOwnSession = makeSession({
      session_key: "admin-sess",
      user: "admin",
      title: "Andor",
    });

    const onEmptyPoll = reconcileAttachedStream(handedOff, [], {
      userDetached: false,
      isExternalHandoff: true,
    });
    assert.equal(onEmptyPoll.nextAttachedStream, handedOff);
    assert.equal(onEmptyPoll.nextUserDetached, false);

    const onPersonalPoll = reconcileAttachedStream(handedOff, [adminOwnSession], {
      userDetached: false,
      isExternalHandoff: true,
    });
    assert.equal(onPersonalPoll.nextAttachedStream, handedOff);
    assert.equal(onPersonalPoll.nextUserDetached, false);

    const refreshedOwnHandoff = makeSession({
      session_key: "other-user-sess",
      user: "maria",
      title: "Severance",
      progress_percent: 80,
    });
    const onMatchingPoll = reconcileAttachedStream(handedOff, [refreshedOwnHandoff], {
      userDetached: false,
      isExternalHandoff: true,
    });
    assert.equal(onMatchingPoll.nextAttachedStream, refreshedOwnHandoff);
  });
});

describe("Chat.tsx attached stream contracts and localized composer fallbacks", () => {
  const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
  const i18nSrc = fs.readFileSync(path.join(frontendDir, "src/i18n.ts"), "utf8");

  it("uses localized chat.attachedStream.defaultTitle instead of hardcoded 'Plex' in composer banner and toggle", () => {
    const bannerStart = chatSrc.indexOf("{attachedStream && (");
    const composerStart = chatSrc.indexOf("export const ChatComposer = memo(");
    const composerEnd = chatSrc.indexOf("export const ChatHistorySidebar = memo(");
    assert.ok(bannerStart !== -1 && composerStart > bannerStart && composerEnd > composerStart);

    const bannerAndComposerSrc = chatSrc.slice(bannerStart, composerEnd);
    assert.doesNotMatch(
      bannerAndComposerSrc,
      /\|\|\s*["']Plex["']/,
      "Composer banner and ChatComposer must not fall back to hardcoded 'Plex'",
    );
    assert.match(
      bannerAndComposerSrc,
      /attachedStream\.title\?\.trim\(\)\s*\|\|\s*t\("chat\.attachedStream\.defaultTitle"\)/,
      "Composer banner should fall back to t('chat.attachedStream.defaultTitle')",
    );
    assert.match(
      bannerAndComposerSrc,
      /attachedStream\?\.title\?\.trim\(\)\s*\|\|\s*t\("chat\.attachedStream\.defaultTitle"\)/,
      "ChatComposer should compute localized fallback title using chat.attachedStream.defaultTitle",
    );

    assert.match(i18nSrc, /defaultTitle:\s*"Plex stream"/);
    assert.match(i18nSrc, /defaultTitle:\s*"Ροή Plex"/);
  });

  it("reconciles attachedStream in checkTelemetry while guarding AbortError and tracking external handoffs", () => {
    assert.match(chatSrc, /reconcileAttachedStream\(prev,\s*sessions,/);
    assert.match(chatSrc, /isAbortError\(mineRes\.reason\)/);
    assert.match(chatSrc, /externalStreamHandoffRef\.current\s*=\s*true/);
    assert.match(chatSrc, /externalStreamHandoffRef\.current\s*=\s*false/);
  });
});
