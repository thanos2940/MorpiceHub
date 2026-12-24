import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
let resolveQuickAskStream;
let resolveStatusCardAskStream;
let AttachedStreamBar;
let ChatComposer;
let i18n;

before(async () => {
  viteServer = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  const [chatMod, i18nMod] = await Promise.all([
    viteServer.ssrLoadModule("/src/pages/Chat.tsx"),
    viteServer.ssrLoadModule("/src/i18n.ts"),
  ]);
  reconcileAttachedStream = chatMod.reconcileAttachedStream;
  resolveQuickAskStream = chatMod.resolveQuickAskStream;
  resolveStatusCardAskStream = chatMod.resolveStatusCardAskStream;
  AttachedStreamBar = chatMod.AttachedStreamBar;
  ChatComposer = chatMod.ChatComposer;
  i18n = i18nMod.default;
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
    assert.match(chatSrc, /const checkStreamTelemetry =[\s\S]*?isAbortError\(err\)/);
    assert.match(chatSrc, /externalStreamHandoffRef\.current\s*=\s*true/);
    assert.match(chatSrc, /externalStreamHandoffRef\.current\s*=\s*false/);
  });

  it("passes attachedStream, activeSession, and onToggleStream to landing and thread ChatComposers and shares AttachedStreamBar with a 44px Detach button", () => {
    const landingComposerMatch = chatSrc.match(/<ChatComposer[\s\S]*?variant="landing"[\s\S]*?\/>/);
    assert.ok(landingComposerMatch, "Landing ChatComposer JSX should exist");
    assert.match(landingComposerMatch[0], /attachedStream=\{attachedStream\}/);
    assert.match(landingComposerMatch[0], /activeSession=\{activeSession\}/);
    assert.match(landingComposerMatch[0], /onToggleStream=\{handleToggleStream\}/);

    const threadComposerMatch = chatSrc.match(/<ChatComposer[\s\S]*?variant="thread"[\s\S]*?\/>/);
    assert.ok(threadComposerMatch, "Thread ChatComposer JSX should exist");
    assert.match(threadComposerMatch[0], /attachedStream=\{attachedStream\}/);
    assert.match(threadComposerMatch[0], /activeSession=\{activeSession\}/);
    assert.match(threadComposerMatch[0], /onToggleStream=\{handleToggleStream\}/);

    const barUsages = [
      ...chatSrc.matchAll(
        /<AttachedStreamBar[\s\S]*?attachedStream=\{attachedStream\}[\s\S]*?onDetach=\{handleDetachStream\}[\s\S]*?\/>/g,
      ),
    ];
    assert.equal(
      barUsages.length,
      2,
      "Both landing and active thread composers should render the shared AttachedStreamBar wired to handleDetachStream",
    );

    const landingComposerIdx = chatSrc.indexOf('variant="landing"');
    const threadComposerIdx = chatSrc.indexOf('variant="thread"');
    assert.ok(
      barUsages[0].index < landingComposerIdx,
      "Landing AttachedStreamBar should render above the landing ChatComposer",
    );
    assert.ok(
      barUsages[1].index > landingComposerIdx && barUsages[1].index < threadComposerIdx,
      "Thread AttachedStreamBar should render above the active thread ChatComposer",
    );

    const barDefStart = chatSrc.indexOf("export const AttachedStreamBar = memo(");
    const composerStart = chatSrc.indexOf("export const ChatComposer = memo(");
    assert.ok(barDefStart !== -1 && composerStart > barDefStart);
    const barDefSrc = chatSrc.slice(barDefStart, composerStart);
    assert.match(barDefSrc, /t\("now\.askingAbout"\)/);
    assert.match(barDefSrc, /onClick=\{onDetach\}/);
    assert.match(barDefSrc, /t\("chat\.attachedStream\.detach"\)/);
    assert.match(barDefSrc, /min-h-\[44px\] min-w-\[44px\]/);
  });

  it("routes non-stream quick-asks and StatusCard downloads through explicit null stream resolvers", () => {
    assert.match(chatSrc, /resolveQuickAskStream\(stream,\s*activeSession\)/);
    assert.match(chatSrc, /resolveStatusCardAskStream\(stream\)/);
    assert.doesNotMatch(chatSrc, /void send\(prompt,\s*stream \?\? undefined\)/);
    assert.doesNotMatch(
      chatSrc,
      /void send\(prompt,\s*stream \? \(activeSession \?\? undefined\) : undefined\)/,
    );
  });
});

describe("non-stream landing action overrides", () => {
  it("resolveQuickAskStream returns explicit null when wantsStream is false even with active playback", () => {
    const active = makeSession({ session_key: "sess-1", title: "Dune: Part Two" });

    assert.equal(resolveQuickAskStream(false, active), null);
    assert.equal(resolveQuickAskStream(false, null), null);
    assert.equal(resolveQuickAskStream(true, active), active);
    assert.equal(resolveQuickAskStream(true, null), undefined);
  });

  it("resolveStatusCardAskStream returns explicit null when stream is omitted (e.g. Downloads row)", () => {
    const active = makeSession({ session_key: "sess-1", title: "Dune: Part Two" });

    assert.equal(resolveStatusCardAskStream(undefined), null);
    assert.equal(resolveStatusCardAskStream(null), null);
    assert.equal(resolveStatusCardAskStream(active), active);
  });
});

describe("ChatComposer landing stream toggle rendering", () => {
  const baseProps = {
    variant: "landing",
    hasPendingImage: false,
    onToggleStream: () => {},
    onAttachImageClick: () => {},
    onPaste: () => {},
    onSubmit: () => {},
    lang: "en",
  };

  it("renders highlighted 44px film toggle with aria-pressed=true when attachedStream is active on landing", async () => {
    await i18n.changeLanguage("en");
    const session = makeSession({ title: "Dune: Part Two" });
    const html = renderToStaticMarkup(
      React.createElement(ChatComposer, {
        ...baseProps,
        attachedStream: session,
        activeSession: session,
      }),
    );

    assert.match(html, /aria-pressed="true"/);
    assert.match(html, /aria-label="Detach: Dune: Part Two"/);
    assert.match(html, /title="Asking about Dune: Part Two"/);
    assert.match(html, /h-11 w-11/);
    assert.match(html, /bg-warning\/\[0\.14\]/);
  });

  it("renders unpressed film toggle with aria-pressed=false when detached while activeSession exists", async () => {
    await i18n.changeLanguage("en");
    const session = makeSession({ title: "Dune: Part Two" });
    const html = renderToStaticMarkup(
      React.createElement(ChatComposer, {
        ...baseProps,
        attachedStream: null,
        activeSession: session,
      }),
    );

    assert.match(html, /aria-pressed="false"/);
    assert.match(html, /aria-label="Attach active stream"/);
    assert.doesNotMatch(html, /bg-warning\/\[0\.14\]/);
  });

  it("localizes landing film toggle labels in Greek and omits toggle when no stream is active", async () => {
    await i18n.changeLanguage("el");
    const session = makeSession({ title: "Dune: Part Two" });
    const attachedHtml = renderToStaticMarkup(
      React.createElement(ChatComposer, {
        ...baseProps,
        lang: "el",
        attachedStream: session,
        activeSession: session,
      }),
    );
    assert.match(attachedHtml, /aria-label="Αφαίρεση: Dune: Part Two"/);
    assert.match(attachedHtml, /title="Ρωτάς για Dune: Part Two"/);

    const idleHtml = renderToStaticMarkup(
      React.createElement(ChatComposer, {
        ...baseProps,
        lang: "el",
        attachedStream: null,
        activeSession: null,
      }),
    );
    assert.doesNotMatch(idleHtml, /aria-pressed=/);
  });
});

describe("AttachedStreamBar shared stream context rendering", () => {
  it("renders amber indicator, localized Asking about label, truncated title, and 44x44px Detach pill in EN", async () => {
    await i18n.changeLanguage("en");
    const session = makeSession({ title: "Severance — S02E04 Woe's Hollow" });
    const html = renderToStaticMarkup(
      React.createElement(AttachedStreamBar, {
        attachedStream: session,
        onDetach: () => {},
        className: "mx-auto mb-2 w-full max-w-3xl px-2",
      }),
    );

    assert.match(html, /bg-warning/);
    assert.match(html, /Asking about/);
    assert.match(html, /Severance — S02E04 Woe(?:&#x27;|')s Hollow/);
    assert.match(html, /min-h-\[44px\] min-w-\[44px\]/);
    assert.match(html, />Detach<\/span>/);
    assert.match(html, /aria-label="Detach: Severance — S02E04 Woe(?:&#x27;|')s Hollow"/);
  });

  it("renders Greek labels and localized fallback title when stream title is blank", async () => {
    await i18n.changeLanguage("el");
    const session = makeSession({ title: "   " });
    const html = renderToStaticMarkup(
      React.createElement(AttachedStreamBar, {
        attachedStream: session,
        onDetach: () => {},
      }),
    );

    assert.match(html, /Ρωτάς για/);
    assert.match(html, /Ροή Plex/);
    assert.match(html, />Αφαίρεση<\/span>/);
    assert.match(html, /aria-label="Αφαίρεση: Ροή Plex"/);
    assert.match(html, /min-h-\[44px\] min-w-\[44px\]/);
  });
});
