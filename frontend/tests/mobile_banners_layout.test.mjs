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
const FRONTEND_ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.resolve(FRONTEND_ROOT, "src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(SRC_DIR, relPath), "utf8");
}

if (!globalThis.document) {
  globalThis.document = { documentElement: { lang: "el" } };
}
if (!globalThis.window) {
  globalThis.window = {
    location: { pathname: "/hub/", origin: "http://localhost" },
    addEventListener() {},
    removeEventListener() {},
  };
}

const server = await createServer({
  root: FRONTEND_ROOT,
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  appType: "custom",
  logLevel: "silent",
});

test.after(async () => {
  await server.close();
});

const i18nMod = await server.ssrLoadModule("/src/i18n.ts");
const i18n = i18nMod.default;
const { default: UsersTab } = await server.ssrLoadModule("/src/pages/admin/UsersTab.tsx");

test("index.css defines shared .banner-stack primitives and .banner-actions safe pill row", () => {
  const css = readSrc("index.css");
  assert.match(
    css,
    /\.banner-stack\s*\{[^}]*@apply[^;]*flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between;/,
  );
  assert.match(
    css,
    /\.banner-stack-body\s*\{[^}]*@apply[^;]*flex min-w-0 items-start gap-2\.5 text-subhead text-label sm:items-center;/,
  );
  assert.match(
    css,
    /\.banner-stack-icon\s*\{[^}]*@apply[^;]*mt-0\.5 h-5 w-5 shrink-0 text-warning sm:mt-0;/,
  );
  assert.match(
    css,
    /\.banner-stack-action\s*\{[^}]*@apply[^;]*w-full shrink-0 min-h-\[44px\] sm:min-h-\[34px\] sm:w-auto;/,
  );
  assert.match(
    css,
    /\.banner-actions\s*\{[^}]*@apply[^;]*flex shrink-0 flex-wrap items-center gap-3;/,
  );
});

test("ChunkErrorBoundary compact variant uses shared .banner-stack without importing UI_SHARED_MODULES", () => {
  const src = readSrc("components/ChunkErrorBoundary.tsx");
  assert.doesNotMatch(
    src,
    /^\s*import\s+(?!type\b)[^;]*["'][^"']*InlineErrorBanner["']/m,
    "ChunkErrorBoundary must not import InlineErrorBanner",
  );
  assert.match(
    src,
    /if\s*\(variant === "compact"\)\s*\{[\s\S]*?className="banner-stack rounded-card bg-warning\/\[0\.1\] px-4 py-3 ring-1 ring-inset ring-warning\/25"[\s\S]*?className="banner-stack-body"[\s\S]*?<AlertIcon className="banner-stack-icon" \/>[\s\S]*?className="btn btn-sm btn-gray banner-stack-action"/,
  );
});

test("PWAInstallPrompt uses two-row mobile layout with full-width tinted action and 44px dismiss target", () => {
  const src = readSrc("components/PWAInstallPrompt.tsx");
  assert.match(
    src,
    /className="flex flex-col gap-3 rounded-card bg-surface px-4 py-3 animate-fade-up lg:hidden"/,
  );
  assert.match(
    src,
    /onClick=\{dismiss\}[\s\S]*?className="[^"]*\bh-11 w-11\b[^"]*"/,
  );
  assert.match(
    src,
    /onClick=\{openModal\}[\s\S]*?className="btn btn-sm btn-tinted w-full"/,
  );
});

test("Admin degraded banner uses .banner-actions and 44px-safe warning pills", () => {
  const adminSrc = readSrc("pages/Admin.tsx");
  const bannerMatch = adminSrc.match(
    /adminDegradedBanner && tab !== "integrations"[\s\S]*?<div className="banner-actions">([\s\S]*?)<\/div>/,
  );
  assert.ok(bannerMatch, "Expected adminDegradedBanner .banner-actions block in Admin.tsx");
  const pillMatches = bannerMatch[1].match(/className="[^"]*\bmin-h-\[44px\][^"]*"/g) ?? [];
  assert.equal(
    pillMatches.length,
    3,
    "All three adminDegradedBanner action pills must use min-h-[44px]",
  );
});

test("UsersTab renders librariesError via InlineErrorBanner with stacked layout and loading state", async () => {
  for (const lang of ["el", "en"]) {
    await i18n.changeLanguage(lang);
    const tFixed = i18n.getFixedT(lang);
    const errMsg = tFixed("admin.errors.plex_libraries_failed");

    const idleHtml = renderToStaticMarkup(
      React.createElement(
        I18nextProvider,
        { i18n },
        React.createElement(UsersTab, {
          users: [],
          libraries: [],
          selectedLibs: new Set(),
          librariesError: { message: errMsg },
          retryingLibraries: false,
          emailConfigured: false,
          lang,
          onToggleLibrary: () => {},
          onRetryLibraries: () => {},
          onUserUpdated: () => {},
          onToast: () => {},
        }),
      ),
    );
    assert.match(idleHtml, /role="alert"/);
    assert.match(idleHtml, /class="banner-stack rounded-card bg-warning\/\[0\.1\]/);
    assert.match(idleHtml, /class="btn btn-sm btn-gray banner-stack-action"/);
    assert.ok(idleHtml.includes(errMsg));
    assert.doesNotMatch(idleHtml, /aria-busy="true"/);

    const retryingHtml = renderToStaticMarkup(
      React.createElement(
        I18nextProvider,
        { i18n },
        React.createElement(UsersTab, {
          users: [],
          libraries: [],
          selectedLibs: new Set(),
          librariesError: { message: errMsg },
          retryingLibraries: true,
          emailConfigured: false,
          lang,
          onToggleLibrary: () => {},
          onRetryLibraries: () => {},
          onUserUpdated: () => {},
          onToast: () => {},
        }),
      ),
    );
    assert.match(retryingHtml, /disabled=""/);
    assert.match(retryingHtml, /aria-busy="true"/);
  }
});
