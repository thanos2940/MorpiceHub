import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { Route, Routes } from "react-router-dom";
import { StaticRouter } from "react-router-dom/server.js";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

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
  await i18n.changeLanguage(lang);
  const renderOnce = () =>
    renderToStaticMarkup(
      React.createElement(
        I18nextProvider,
        { i18n },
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
      ),
    );

  let html = renderOnce();
  if (url.startsWith("/guides/")) {
    await server.ssrLoadModule("./src/pages/guides/InteractiveGuideViewer.tsx");
    for (let i = 0; i < 20 && !html.includes("Step "); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      html = renderOnce();
    }
  }
  return html;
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
  assert.doesNotMatch(html, /discord/i);
});

test("InteractiveGuideViewer restores ?device and ?step, shows Copy link button, and shows guest help", async () => {
  const html = await renderGuidesRoute("/guides/playback-quality?device=tv&step=2", "en");
  assert.ok(html.includes("Step 2 of 3"));
  assert.ok(html.includes('aria-label="Copy link"'));
  assert.ok(html.includes("Still having trouble?"));
  assert.ok(html.includes("Sign in with Plex to ask Assistant"));
});

test("New copy-link and guest recovery strings exist in both EN and EL catalogs", () => {
  const keys = [
    "signInWithPlex",
    "copyLink",
    "linkCopied",
    "linkCopiedBody",
    "copyLinkFailedTitle",
    "copyLinkFailedBody",
    "guestSignInTitle",
    "guestSignInSub",
  ];
  for (const key of keys) {
    assert.ok(en.guides[key]?.trim().length > 0, `Missing en.guides.${key}`);
    assert.ok(el.guides[key]?.trim().length > 0, `Missing el.guides.${key}`);
  }
});

test("Signed-out Guides routes link guest brand and sign-in actions to /login instead of /", async () => {
  const step1Html = await renderGuidesRoute("/guides", "en");
  assert.ok(step1Html.includes('aria-label="MorpiceHub"'));
  assert.match(step1Html, /<a[^>]*aria-label="MorpiceHub"[^>]*href="\/login"/);
  assert.match(step1Html, /<a[^>]*href="\/login"[^>]*>Sign in<\/a>/);
  assert.match(step1Html, /<a[^>]*href="\/login"[^>]*>[\s\S]*?Sign in with Plex to ask Assistant/);
  assert.equal(step1Html.includes('href="/"'), false);

  const viewerHtml = await renderGuidesRoute("/guides/playback-quality?device=web&step=2", "en");
  assert.equal(viewerHtml.includes('href="/"'), false);
  assert.match(viewerHtml, /<a[^>]*href="\/login"[^>]*>Sign in<\/a>/);

  // Verify celebration CTA in source also targets /login.
  const viewerSrc = fs.readFileSync(path.join(srcDir, "pages/guides/InteractiveGuideViewer.tsx"), "utf8");
  assert.match(
    viewerSrc,
    /!signedIn\s*&&\s*\(\s*<Link\s+to="\/login"[\s\S]*?guides\.signInWithPlex/,
    "Celebration guest Sign in CTA must target /login",
  );
});

test("Signed-out InteractiveGuideViewer keeps NavBar to 2 trailing controls and places Share inline in step card", async () => {
  const html = await renderGuidesRoute("/guides/playback-quality?device=web&step=2", "en");
  const headerMatch = html.match(/<header[\s\S]*?<\/header>/);
  assert.ok(headerMatch, "Expected <header> in InteractiveGuideViewer");
  const headerHtml = headerMatch[0];

  // Header must NOT contain the Copy link / Share button for signed-out guests.
  assert.equal(headerHtml.includes('aria-label="Copy link"'), false);
  assert.ok(headerHtml.includes(`aria-label="${en.guides.switchLanguageAria}"`));
  assert.ok(headerHtml.includes('href="/login"'));

  // Inline share button must appear outside <header> inside the walkthrough card with hit-44.
  const bodyHtml = html.slice(html.indexOf("</header>") + "</header>".length);
  assert.match(
    bodyHtml,
    /<button[^>]*aria-label="Copy link"[^>]*class="[^"]*\bhit-44\b[^"]*"/,
    "Inline guest share button must live in walkthrough card header and include hit-44",
  );
});

test("Guides resets scroll on step/device changes, auto-scrolls active device pill, and NavBar protects trailing controls", () => {
  const viewerSrc = fs.readFileSync(path.join(srcDir, "pages/guides/InteractiveGuideViewer.tsx"), "utf8");
  assert.match(
    viewerSrc,
    /const goToStep = \(nextIndex: number\) => \{[\s\S]*?scrollPaneToTop\(viewerRef\.current\);/,
    "goToStep must call scrollPaneToTop(viewerRef.current)",
  );
  assert.match(
    viewerSrc,
    /setSearchParams\(\{ device: p\.id, step: "1" \}, \{ replace: true \}\);\s*scrollPaneToTop\(viewerRef\.current\);/,
    "Device pill click handler must call scrollPaneToTop(viewerRef.current)",
  );
  assert.match(
    viewerSrc,
    /from "\.\.\/\.\.\/utils\/scroll"/,
    "InteractiveGuideViewer.tsx must import scrollElementIntoView from ../../utils/scroll",
  );
  assert.match(
    viewerSrc,
    /scrollElementIntoView\(\s*platformButtonRefs\.current\[platformId\],\s*\{\s*inline:\s*"center",\s*block:\s*"nearest",?\s*\}\s*\)/,
    "Active device pill must use scrollElementIntoView with inline: 'center' and block: 'nearest'",
  );

  const navBarSrc = fs.readFileSync(path.join(srcDir, "components/NavBar.tsx"), "utf8");
  assert.match(
    navBarSrc,
    /min-w-max flex-1 basis-0 items-center justify-end/,
    "NavBar trailing slot must use min-w-max so controls do not shrink or collide on narrow viewports",
  );
});

test("Layout, Guides, and InteractiveGuideViewer reset pane scroll on pathname changes, walkthrough entry, guide switch, and Back navigation", () => {
  const layoutSrc = fs.readFileSync(path.join(srcDir, "components/Layout.tsx"), "utf8");
  assert.match(
    layoutSrc,
    /useEffect\(\(\) => \{\s*mainRef\.current\?\.scrollTo\(\{ top: 0 \}\);\s*\}, \[location\.pathname, isChatPane\]\);/,
    "Layout.tsx must reset mainRef scroll on [location.pathname, isChatPane] changes",
  );

  const guidesSrc = fs.readFileSync(path.join(srcDir, "pages/Guides.tsx"), "utf8");
  assert.match(
    guidesSrc,
    /useEffect\(\(\) => \{\s*scrollPaneToTop\(rootRef\.current\);\s*\}, \[guideId, issueParam\]\);/,
    "Guides.tsx must reset pane scroll in a useEffect keyed on [guideId, issueParam]",
  );
  assert.match(
    guidesSrc,
    /warmWizardGuide\(\);\s*scrollPaneToTop\(rootRef\.current\);\s*navigate\(`\/guides\/\$\{wizardSelectedGuide\.id\}\?device=\$\{platform\.id\}`\);/,
    "Guides.tsx Step 2 device click must reset pane scroll before navigating to a walkthrough",
  );
  assert.match(
    guidesSrc,
    /if \(guide\.platforms\.length === 1\) \{\s*scrollPaneToTop\(rootRef\.current\);\s*navigate\(`\/guides\/\$\{guide\.id\}\?device=\$\{guide\.platforms\[0\]\.id\}`\);/,
    "Guides.tsx Step 1 single-platform click must reset pane scroll before navigating to a walkthrough",
  );

  const viewerSrc = fs.readFileSync(path.join(srcDir, "pages/guides/InteractiveGuideViewer.tsx"), "utf8");
  assert.match(
    viewerSrc,
    /useEffect\(\(\) => \{\s*setShowCelebration\(false\);\s*scrollPaneToTop\(viewerRef\.current\);\s*scrollElementIntoView\(\s*platformButtonRefs\.current\[platformId\],\s*\{\s*inline:\s*"center",\s*block:\s*"nearest",?\s*\}\s*\);\s*\}, \[platformId, guide\.id\]\);/,
    "InteractiveGuideViewer.tsx must call scrollPaneToTop(viewerRef.current) before scrollElementIntoView on mount/guide switch",
  );
  assert.match(
    viewerSrc,
    /back=\{\{\s*label: t\("nav\.guides"\),\s*onClick: \(\) => \{\s*scrollPaneToTop\(viewerRef\.current\);\s*navigate\(backTarget\);\s*\},\s*\}\}/,
    "InteractiveGuideViewer.tsx Back button must call scrollPaneToTop(viewerRef.current) before navigate(backTarget)",
  );
});
