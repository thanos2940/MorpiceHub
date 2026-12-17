import assert from "node:assert/strict";
import test from "node:test";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Route, Routes } from "react-router-dom";
import { StaticRouter } from "react-router-dom/server.js";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});

// Minimal window stub so auth.tsx/NavBar load cleanly in Node SSR.
// Leave `document` undefined so Toast takes its non-portal SSR branch.
globalThis.window ??= {
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {
    return true;
  },
  location: { href: "http://127.0.0.1/hub/guides" },
};

const { default: i18n, en, el } = await server.ssrLoadModule("./src/i18n.ts");
const { AuthProvider } = await server.ssrLoadModule("./src/auth.tsx");
const { guidesIndex } = await server.ssrLoadModule("./src/data/guidesIndex.ts");
const {
  default: GuidesPage,
  parseStepParam,
  getGuideBackTarget,
} = await server.ssrLoadModule("./src/pages/Guides.tsx");

test.after(() => server.close());

async function renderGuidesRoute(url, lang = "en") {
  await i18n.loadNamespaces(["guides"]);
  await i18n.changeLanguage(lang);
  return renderToStaticMarkup(
    React.createElement(
      StaticRouter,
      { location: url },
      React.createElement(
        AuthProvider,
        null,
        React.createElement(
          Routes,
          null,
          React.createElement(Route, {
            path: "/guides",
            element: React.createElement(GuidesPage),
          }),
          React.createElement(Route, {
            path: "/guides/:guideId",
            element: React.createElement(GuidesPage),
          }),
        ),
      ),
    ),
  );
}

test("parseStepParam converts 1-based step param to clamped 0-based index", () => {
  assert.equal(parseStepParam(null, 3), 0);
  assert.equal(parseStepParam("", 3), 0);
  assert.equal(parseStepParam("abc", 3), 0);
  assert.equal(parseStepParam("0", 3), 0);
  assert.equal(parseStepParam("-4", 3), 0);
  assert.equal(parseStepParam("1", 3), 0);
  assert.equal(parseStepParam("2", 3), 1);
  assert.equal(parseStepParam("3", 3), 2);
  assert.equal(parseStepParam("99", 3), 2);
  assert.equal(parseStepParam("2", 1), 0);
});

test("getGuideBackTarget returns ?issue=<id> for multi-platform guides and /guides for single-platform guides", () => {
  for (const guide of guidesIndex) {
    const expected = guide.platforms.length > 1 ? `/guides?issue=${guide.id}` : "/guides";
    assert.equal(getGuideBackTarget(guide), expected);
  }
});

test("GuidesPage renders Step 2 device picker when ?issue=<multi-platform-guide> is present", async () => {
  const html = await renderGuidesRoute("/guides?issue=playback-quality", "en");
  assert.ok(html.includes("Fix Buffering &amp; Video Quality"));
  assert.ok(html.includes("Which device are you watching on?"));
  assert.ok(html.includes("Smart TV (Samsung / LG / Android / PS5)"));
});

test("GuidesPage falls back to Step 1 for unknown or single-platform ?issue values and shows guest recovery", async () => {
  const html = await renderGuidesRoute("/guides?issue=getting-started", "en");
  assert.ok(html.includes("What issue are you experiencing?"));
  assert.ok(html.includes("Still having trouble?"));
  assert.ok(html.includes("Sign in with Plex to ask Assistant"));
  // Default appConfig has discord_invite_url: null, so Discord row is hidden gracefully.
  assert.equal(html.includes("Message Thanos on Discord"), false);
});

test("InteractiveGuideViewer restores ?device and ?step, shows Copy link button, and shows guest help", async () => {
  const html = await renderGuidesRoute("/guides/playback-quality?device=tv&step=2", "en");
  assert.ok(html.includes("Step 2 of 3"));
  assert.ok(html.includes('aria-label="Copy link"'));
  assert.ok(html.includes("Still having trouble?"));
  assert.ok(html.includes("Sign in with Plex to ask Assistant"));
});

test("New copy-link and guest recovery strings exist in both EN and EL catalogs", async () => {
  await i18n.changeLanguage("en");
  await i18n.loadNamespaces(["guides"]);
  await i18n.changeLanguage("el");
  await i18n.loadNamespaces(["guides"]);
  const tEn = i18n.getFixedT("en");
  const tEl = i18n.getFixedT("el");
  const keys = [
    "signInWithPlex",
    "copyLink",
    "linkCopied",
    "linkCopiedBody",
    "copyLinkFailedTitle",
    "copyLinkFailedBody",
    "guestDiscordTitle",
    "guestDiscordSub",
    "guestSignInTitle",
    "guestSignInSub",
  ];
  for (const key of keys) {
    const fullKey = `guides.${key}`;
    assert.ok(tEn(fullKey) !== fullKey && tEn(fullKey).trim().length > 0, `Missing en.${fullKey}`);
    assert.ok(tEl(fullKey) !== fullKey && tEl(fullKey).trim().length > 0, `Missing el.${fullKey}`);
  }
});
