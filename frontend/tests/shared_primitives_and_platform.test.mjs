import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

if (typeof globalThis.document === "undefined") {
  globalThis.document = { documentElement: { lang: "en" } };
}

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "silent",
});
const { default: i18n } = await server.ssrLoadModule("./src/i18n.ts");
const { RefreshIcon } = await server.ssrLoadModule("./src/components/Icons.tsx");
const { Poster } = await server.ssrLoadModule("./src/components/Poster.tsx");
const { QuotaMeterRow, progressToneClass } = await server.ssrLoadModule(
  "./src/components/QuotaMeterRow.tsx",
);
test.after(() => server.close());

function readSrc(relPath) {
  return fs.readFileSync(path.join(srcDir, relPath), "utf8");
}

function listTsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

test("RefreshGlyph is consolidated into RefreshIcon from Icons.tsx", () => {
  const icons = readSrc("components/Icons.tsx");
  assert.match(
    icons,
    /export const RefreshIcon[\s\S]*?strokeWidth="1\.9"/,
    "Icons.tsx must export RefreshIcon with strokeWidth='1.9'",
  );

  for (const rel of ["pages/Admin.tsx", "pages/Requests.tsx", "pages/Subtitles.tsx"]) {
    const content = readSrc(rel);
    assert.doesNotMatch(content, /\bRefreshGlyph\b/, `${rel} must not define or use RefreshGlyph`);
    assert.match(content, /\bRefreshIcon\b/, `${rel} must import and use RefreshIcon`);
  }
});

test("Inline iOS and standalone checks are consolidated into utils/platform.ts", () => {
  const platform = readSrc("utils/platform.ts");
  assert.doesNotMatch(
    platform,
    /^\s*import\s/m,
    "utils/platform.ts must remain dependency-free for main.tsx entry bundle",
  );

  const mainSrc = readSrc("main.tsx");
  assert.match(mainSrc, /from "\.\/utils\/platform"/, "main.tsx must import isIOS from ./utils/platform");
  assert.doesNotMatch(mainSrc, /iPhone\|iPad\|iPod/, "main.tsx must not inline iOS userAgent check");

  // PWA install detection lives in utils/pwaInstall.ts (shared by the banner and modal chunks).
  const pwaSrc = readSrc("utils/pwaInstall.ts");
  assert.match(pwaSrc, /from "\.\/platform"/, "utils/pwaInstall.ts must import from ./platform");
  assert.doesNotMatch(pwaSrc, /display-mode: standalone/, "utils/pwaInstall.ts must not inline standalone check");
  assert.doesNotMatch(pwaSrc, /MacIntel/, "utils/pwaInstall.ts must not inline MacIntel iPadOS check");

  const layoutSrc = readSrc("components/Layout.tsx");
  assert.match(layoutSrc, /from "\.\.\/utils\/platform"/, "Layout.tsx must import isIOS from ../utils/platform");
  assert.doesNotMatch(layoutSrc, /MacIntel/, "Layout.tsx must not inline MacIntel iPadOS check");
});

test("Poster is consolidated into standalone components/Poster.tsx with accessible fallback", () => {
  const poster = readSrc("components/Poster.tsx");
  assert.match(poster, /export function Poster\(/, "Poster.tsx must export Poster");
  assert.match(poster, /aria-hidden="true"/, "Poster fallback span must set aria-hidden='true'");
  assert.match(poster, /iconClassName = "h-6 w-6"/, "Poster must default iconClassName to h-6 w-6");

  for (const rel of [
    "pages/Requests.tsx",
    "pages/Subtitles.tsx",
    "components/ChatWidgets.tsx",
    "components/chat/ChatQuotaWidget.tsx",
    "components/chat/ChatMediaStatusWidgets.tsx",
    "components/chat/ChatMediaDetailWidgets.tsx",
  ]) {
    const content = readSrc(rel);
    assert.doesNotMatch(content, /function Poster\b/, `${rel} must not define local Poster`);
    assert.doesNotMatch(content, /function PosterThumb\b/, `${rel} must not define local PosterThumb`);
    assert.doesNotMatch(content, /<PosterThumb\b/, `${rel} must not render PosterThumb`);
  }

  for (const rel of [
    "components/chat/ChatQuotaWidget.tsx",
    "components/chat/ChatMediaStatusWidgets.tsx",
    "components/chat/ChatMediaDetailWidgets.tsx",
  ]) {
    const src = readSrc(rel);
    assert.match(src, /from "\.\.\/Poster"/, `${rel} must import Poster from ../Poster`);
    assert.match(src, /iconClassName="h-5 w-5"/, `${rel} must pass iconClassName='h-5 w-5'`);
  }
});

test("QuotaMeterRow and progressToneClass are consolidated into standalone components/QuotaMeterRow.tsx", () => {
  const quotaRow = readSrc("components/QuotaMeterRow.tsx");
  assert.match(quotaRow, /export function progressToneClass\(/, "QuotaMeterRow.tsx must export progressToneClass");
  assert.match(quotaRow, /export function QuotaMeterRow\(/, "QuotaMeterRow.tsx must export QuotaMeterRow");
  assert.match(quotaRow, /exceeded \|\| used >= limit/, "progressToneClass must flag danger on exceeded or used >= limit");
  assert.match(quotaRow, /aria-label=\{`\$\{label\}: \$\{meter\.used\} \/ \$\{meter\.limit\}`\}/, "QuotaMeterRow progress bar must include usage in aria-label");

  const adminSrc = readSrc("pages/Admin.tsx");
  const quotasSrc = readSrc("pages/admin/QuotasTab.tsx");
  assert.doesNotMatch(adminSrc, /function QuotaMeterRow\b/, "Admin.tsx must not define local QuotaMeterRow");
  assert.doesNotMatch(quotasSrc, /function QuotaMeterRow\b/, "QuotasTab.tsx must not define local QuotaMeterRow");
  assert.match(quotasSrc, /from "\.\.\/\.\.\/components\/QuotaMeterRow"/, "QuotasTab.tsx must import QuotaMeterRow from standalone module");
  assert.match(quotasSrc, /variant="card"/, "QuotasTab.tsx must use variant='card'");

  const chatQuota = readSrc("components/chat/ChatQuotaWidget.tsx");
  const adminQuota = readSrc("components/chat/AdminQuotasWidget.tsx");
  for (const [label, content] of [
    ["ChatQuotaWidget.tsx", chatQuota],
    ["AdminQuotasWidget.tsx", adminQuota],
  ]) {
    assert.doesNotMatch(content, /function QuotaMeterRow\b/, `${label} must not define local QuotaMeterRow`);
    assert.doesNotMatch(content, /function progressToneClass\b/, `${label} must not define local progressToneClass`);
  }
  assert.match(chatQuota, /import\("\.\.\/QuotaMeterRow"\)/, "ChatQuotaWidget.tsx must lazy-load QuotaMeterRow from ../QuotaMeterRow");
  assert.match(adminQuota, /from "\.\.\/QuotaMeterRow"/, "AdminQuotasWidget.tsx must import QuotaMeterRow from ../QuotaMeterRow");
});

test("No duplicate definitions of RefreshGlyph, PosterThumb, or MacIntel checks remain anywhere in src/", () => {
  for (const file of listTsFiles(srcDir)) {
    const rel = path.relative(srcDir, file);
    const content = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(content, /function RefreshGlyph\b/, `Duplicate RefreshGlyph in ${rel}`);
    assert.doesNotMatch(content, /function PosterThumb\b/, `Duplicate PosterThumb in ${rel}`);
    assert.doesNotMatch(content, /navigator\.platform\s*===\s*["']MacIntel["']/, `Inline MacIntel check in ${rel}`);
  }
});

test("Sheet, useSmoothReveal, ChatEffects, and Guides reuse shared usePresence and scroll utilities", () => {
  const sheetSrc = readSrc("components/Sheet.tsx");
  assert.match(
    sheetSrc,
    /import\s+\{\s*usePresence\s*\}\s+from\s+"\.\.\/hooks\/usePresence"/,
    "Sheet.tsx must import usePresence from ../hooks/usePresence",
  );
  assert.equal(
    (sheetSrc.match(/usePresence\(open,\s*EXIT_MS\)/g) ?? []).length,
    2,
    "Both Sheet and ConfirmSheet must call usePresence(open, EXIT_MS)",
  );
  assert.doesNotMatch(
    sheetSrc,
    /setTimeout\([^;]*\bEXIT_MS\b/,
    "Sheet.tsx must not run manual EXIT_MS setTimeout timers",
  );

  for (const rel of ["hooks/useSmoothReveal.ts", "components/ChatEffects.tsx"]) {
    const content = readSrc(rel);
    assert.match(
      content,
      /import\s+\{[^}]*\bprefersReducedMotion\b[^}]*\}\s+from\s+"\.\.\/utils\/scroll"/,
      `${rel} must import prefersReducedMotion from ../utils/scroll`,
    );
    assert.doesNotMatch(
      content,
      /function prefersReducedMotion\b/,
      `${rel} must not define a local prefersReducedMotion helper`,
    );
  }

  const guidesViewerSrc = readSrc("pages/guides/InteractiveGuideViewer.tsx");
  assert.match(
    guidesViewerSrc,
    /import\s+\{[^}]*\bscrollElementIntoView\b[^}]*\}\s+from\s+"\.\.\/\.\.\/utils\/scroll"/,
    "InteractiveGuideViewer.tsx must import scrollElementIntoView from ../../utils/scroll",
  );
  assert.doesNotMatch(
    guidesViewerSrc,
    /prefers-reduced-motion:\s*reduce/,
    "InteractiveGuideViewer.tsx must not inline a prefers-reduced-motion check",
  );
  assert.doesNotMatch(
    readSrc("pages/Guides.tsx"),
    /prefers-reduced-motion:\s*reduce/,
    "Guides.tsx must not inline a prefers-reduced-motion check",
  );
});

test("RefreshIcon renders with strokeWidth=1.9, aria-hidden, and default h-5 w-5", () => {
  const html = renderToStaticMarkup(React.createElement(RefreshIcon));
  assert.match(html, /class="h-5 w-5"/);
  assert.match(html, /stroke-width="1\.9"/);
  assert.match(html, /aria-hidden="true"/);

  const custom = renderToStaticMarkup(React.createElement(RefreshIcon, { className: "h-4 w-4" }));
  assert.match(custom, /class="h-4 w-4"/);
});

test("Poster renders accessible fallback span with configurable iconClassName and FadeImage with alt", () => {
  const fallbackDefault = renderToStaticMarkup(
    React.createElement(Poster, { src: null, className: "h-24 w-16 rounded-[10px]" }),
  );
  assert.match(fallbackDefault, /aria-hidden="true"/);
  assert.match(fallbackDefault, /class="h-6 w-6"/);

  const fallbackSmall = renderToStaticMarkup(
    React.createElement(Poster, {
      src: null,
      alt: "Inception",
      className: "h-12 w-8 rounded-md",
      iconClassName: "h-5 w-5",
    }),
  );
  assert.match(fallbackSmall, /aria-hidden="true"/);
  assert.match(fallbackSmall, /class="h-5 w-5"/);

  const withSrc = renderToStaticMarkup(
    React.createElement(Poster, {
      src: "https://example.test/poster.jpg",
      alt: "Inception",
      className: "h-24 w-16 rounded-[10px]",
    }),
  );
  assert.match(withSrc, /<img[^>]*src="https:\/\/example\.test\/poster\.jpg"/);
  assert.match(withSrc, /alt="Inception"/);
  assert.match(withSrc, /ring-1 ring-white\/10/);
});

test("progressToneClass applies danger on exceeded or used >= limit, warn at >=80%, and ok below", () => {
  assert.equal(progressToneClass(5, 5, false), "hub-progress-danger");
  assert.equal(progressToneClass(6, 5, false), "hub-progress-danger");
  assert.equal(progressToneClass(1, 5, true), "hub-progress-danger");
  assert.equal(progressToneClass(4, 5, false), "hub-progress-warn");
  assert.equal(progressToneClass(3, 5, false), "hub-progress-ok");
});

test("QuotaMeterRow renders card and inline variants with consistent danger tone and aria-label", async () => {
  await i18n.changeLanguage("en");
  const meter = {
    used: 5,
    limit: 5,
    exceeded: false,
    pending_held: 2,
    watchlist_usage: 3,
    watchlist_cap: 10,
    watchlist_cap_exceeded: false,
    reset_date: "2026-12-31T00:00:00Z",
  };

  const cardNullHtml = renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(QuotaMeterRow, { label: "Movies", meter: null, variant: "card" }),
    ),
  );
  assert.match(cardNullHtml, /bg-surface-2/);
  assert.match(cardNullHtml, /Movies: —/);

  const cardHtml = renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(QuotaMeterRow, { label: "Movies", meter, variant: "card" }),
    ),
  );
  assert.match(cardHtml, /rounded-\[12px\] bg-surface-2 px-3 py-2\.5/);
  assert.match(cardHtml, /hub-progress-danger/);
  assert.match(cardHtml, /aria-label="Movies: 5 \/ 5"/);

  const inlineHtml = renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(QuotaMeterRow, { label: "Movies", meter, variant: "inline", lang: "en" }),
    ),
  );
  assert.match(inlineHtml, /tag tag-amber/);
  assert.match(inlineHtml, /hub-progress-danger/);
  assert.match(inlineHtml, /aria-label="Movies: 5 \/ 5"/);
  assert.match(inlineHtml, /Dec 31/);
});
