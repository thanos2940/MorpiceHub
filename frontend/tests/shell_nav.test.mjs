import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { createServer } from "vite";

const store = new Map();
const storage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => void store.set(k, String(v)),
  removeItem: (k) => void store.delete(k),
  key: (i) => [...store.keys()][i] ?? null,
  get length() {
    return store.size;
  },
  clear: () => store.clear(),
};
globalThis.localStorage = storage;
globalThis.sessionStorage = storage;

// Static rendering never runs layout effects; React says so once per component.
const consoleError = console.error;
console.error = (...args) => {
  if (!String(args[0]).includes("useLayoutEffect does nothing on the server")) consoleError(...args);
};

let server;
let i18n;
let tabsForRole;
const mods = {};

before(async () => {
  server = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    logLevel: "error",
  });
  i18n = (await server.ssrLoadModule("./src/i18n.ts")).default;
  mods.auth = await server.ssrLoadModule("./src/auth.tsx");
  mods.offline = await server.ssrLoadModule("./src/utils/offlineStore.ts");
  mods.config = await server.ssrLoadModule("./src/appConfig.ts");
  mods.layout = await server.ssrLoadModule("./src/components/Layout.tsx");
  mods.toast = await server.ssrLoadModule("./src/components/ToastProvider.tsx");
  mods.announcer = await server.ssrLoadModule("./src/components/LiveAnnouncer.tsx");
  mods.account = await server.ssrLoadModule("./src/pages/Account.tsx");
  mods.guides = await server.ssrLoadModule("./src/pages/Guides.tsx");
  tabsForRole = (await server.ssrLoadModule("./src/hooks/tabSwipeShared.ts")).tabsForRole;
});
after(() => server?.close());
beforeEach(async () => {
  store.clear();
  await i18n.changeLanguage("en");
});

const h = React.createElement;

/** First paint, before any effect or request, for a cached user (or a guest). */
function firstPaint(path, role, page = null) {
  if (role) {
    mods.auth.setSignedInHint(true);
    mods.offline.saveOfflineUser({
      id: 7,
      username: "Sam",
      email: null,
      avatar_url: null,
      role,
      locale: i18n.language,
      can_request: true,
    });
  }
  const { ToastProvider } = mods.toast;
  const { LiveAnnouncerProvider } = mods.announcer;
  const content = page ? h(Routes, null, h(Route, { path, element: h(page) })) : null;
  return renderToStaticMarkup(
    h(
      I18nextProvider,
      { i18n },
      h(
        MemoryRouter,
        { initialEntries: [path] },
        h(
          mods.auth.AuthProvider,
          null,
          h(
            LiveAnnouncerProvider,
            null,
            h(ToastProvider, null, role ? h(mods.layout.default, null, content) : content),
          ),
        ),
      ),
    ),
  );
}

const nav = (html, label) => html.match(new RegExp(`<nav aria-label="${label}"[\\s\\S]*?</nav>`))[0];
const hrefs = (html) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

test("tabsForRole gives everyone five tabs and swaps Help for Admin for the owner", () => {
  const member = ["/", "/requests", "/subtitles", "/guides", "/account"];
  assert.deepEqual(tabsForRole("admin"), ["/", "/requests", "/subtitles", "/admin", "/account"]);
  for (const role of ["user", undefined, null, "ADMIN"]) assert.deepEqual(tabsForRole(role), member);
  assert.equal(tabsForRole("admin"), tabsForRole("admin"), "stable identity for hook deps");
  assert.equal(mods.layout.tabsForRole, tabsForRole);
});

test("the cached role decides the tab bar on the very first paint", () => {
  for (const role of ["admin", "user"]) {
    store.clear();
    const bar = nav(firstPaint("/requests", role), "Tabs");
    assert.deepEqual(hrefs(bar), [...tabsForRole(role)], role);
    assert.match(bar, /data-mobile-tab-pill=""[^>]*width:20%;transform:translate3d\(100%/);
  }
});

test("the owner's sidebar keeps Help beside Admin; members see no Admin", () => {
  assert.deepEqual(hrefs(nav(firstPaint("/", "admin"), "Primary")), [
    "/", "/requests", "/subtitles", "/admin", "/guides",
  ]);
  store.clear();
  assert.deepEqual(hrefs(nav(firstPaint("/", "user"), "Primary")), [
    "/", "/requests", "/subtitles", "/guides",
  ]);
});

test("the pill marks Admin on /admin, and Profile while the owner reads Help", () => {
  const pillAt = (path, role) => {
    store.clear();
    return Number(nav(firstPaint(path, role), "Tabs").match(/translate3d\((\d+)%/)[1]) / 100;
  };
  assert.equal(pillAt("/admin", "admin"), 3);
  assert.equal(pillAt("/guides", "admin"), 4);
  assert.equal(pillAt("/guides", "user"), 3);
});

test("Account links the owner to Help in both languages, and does not repeat a member's tab", async () => {
  for (const [lang, title] of [["en", "Help &amp; Guides"], ["el", "Βοήθεια &amp; Οδηγοί"]]) {
    await i18n.changeLanguage(lang);
    store.clear();
    const main = firstPaint("/account", "admin", mods.account.default).match(/<main[\s\S]*<\/main>/)[0];
    const row = main.match(/<a class="row row-press" href="\/guides"[\s\S]*?<\/a>/);
    assert.ok(row?.[0].includes(title), lang);
  }
  await i18n.changeLanguage("en");
  store.clear();
  const main = firstPaint("/account", "user", mods.account.default).match(/<main[\s\S]*<\/main>/)[0];
  assert.doesNotMatch(main, /href="\/guides"/);
});

test("guest bar controls collapse on phones without losing their names", async () => {
  for (const [lang, signIn] of [["en", "Sign in"], ["el", "Σύνδεση"]]) {
    await i18n.changeLanguage(lang);
    const header = firstPaint("/guides", null, mods.guides.default).match(/<header[\s\S]*?<\/header>/)[0];
    assert.match(header, /^<header[^>]*class="nav-bar group\/nav /);
    const [icon, text] = [...header.matchAll(/<a [^>]*>/g)]
      .map((m) => m[0])
      .filter((a) => a.includes("bg-accent"));
    assert.ok(icon.includes("sm:hidden") && icon.includes(`aria-label="${signIn}"`), lang);
    assert.ok(text.includes("hidden") && text.includes("sm:flex") && text.includes("data-nav-wide"));
    // The language button makes way for the title, never under keyboard focus.
    assert.match(header, /max-sm:group-data-\[scrolled=true\]\/nav:\[&amp;:not\(:focus-visible\)\]:hidden/);
  }
});
