import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { createServer } from "vite";

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSrc = (rel) => fs.readFileSync(path.join(frontendDir, "src", rel), "utf8");

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** Just enough DOM for React to mount into, with a browser's focus rules:
 *  removing or disabling the focused control drops focus to `body`. */
class StubNode {
  constructor(nodeType, tagName, doc) {
    this.nodeType = nodeType;
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName;
    this.namespaceURI = "http://www.w3.org/1999/xhtml";
    this.ownerDocument = doc;
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = { setProperty() {}, removeProperty() {} };
    this.scrollTop = 0;
  }
  get isConnected() {
    let cur = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur.nodeType === 9;
  }
  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get nextSibling() {
    const list = this.parentNode?.childNodes ?? [];
    return list[list.indexOf(this) + 1] ?? null;
  }
  get textContent() {
    return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(value) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (value) this.appendChild(this.ownerDocument.createTextNode(value));
  }
  get disabled() { return this.hasAttribute("disabled"); }
  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, ref) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, child);
    return child;
  }
  removeChild(child) {
    const doc = this.ownerDocument ?? this;
    if (child.contains(doc.activeElement)) doc.activeElement = doc.body;
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(name, value) {
    this.attributes.set(name.toLowerCase(), String(value));
    const doc = this.ownerDocument;
    if (name === "disabled" && doc.activeElement === this) doc.activeElement = doc.body;
  }
  getAttribute(name) { return this.attributes.get(name.toLowerCase()) ?? null; }
  hasAttribute(name) { return this.attributes.has(name.toLowerCase()); }
  removeAttribute(name) { this.attributes.delete(name.toLowerCase()); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  dispatchEvent(event) {
    event.target ??= this;
    event.preventDefault ??= () => {};
    event.stopPropagation ??= () => {};
    for (const fn of [...(this.listeners.get(event.type) ?? [])]) fn.call(this, event);
    if (event.bubbles) this.parentNode?.dispatchEvent(event);
    return true;
  }
  focus() { if (!this.disabled) this.ownerDocument.activeElement = this; }
  blur() { this.ownerDocument.activeElement = this.ownerDocument.body; }
  contains(other) {
    for (let cur = other; cur; cur = cur.parentNode) if (cur === this) return true;
    return false;
  }
  matches(selector) {
    if (selector.startsWith(".")) {
      return (this.getAttribute("class") ?? "").split(/\s+/).includes(selector.slice(1));
    }
    return this.tagName === selector.toUpperCase();
  }
  closest(selector) {
    for (let cur = this; cur?.nodeType === 1; cur = cur.parentNode) {
      if (cur.matches(selector)) return cur;
    }
    return null;
  }
  getClientRects() { return [{}]; }
  getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0, right: 0, bottom: 0 }; }
  querySelectorAll() { return []; }
  querySelector() { return null; }
}

function findAll(root, predicate) {
  return root.childNodes.flatMap((n) => [
    ...(n.nodeType === 1 && predicate(n) ? [n] : []),
    ...findAll(n, predicate),
  ]);
}
const find = (root, predicate) => findAll(root, predicate)[0] ?? null;
const classes = (el) => new Set((el.getAttribute("class") ?? "").split(/\s+/));

const doc = new StubNode(9, "#document", null);
doc.ownerDocument = doc;
doc.createElement = (tag) => new StubNode(1, tag, doc);
doc.createElementNS = (_ns, tag) => new StubNode(1, tag, doc);
doc.createTextNode = (text) => Object.assign(new StubNode(3, "#text", doc), { nodeValue: String(text) });
doc.createComment = (text) => Object.assign(new StubNode(8, "#comment", doc), { nodeValue: text });
doc.documentElement = doc.appendChild(doc.createElement("html"));
doc.body = doc.documentElement.appendChild(doc.createElement("body"));
doc.activeElement = doc.body;
doc.visibilityState = "visible";
doc.getElementById = (id) => find(doc, (n) => n.getAttribute("id") === id);

globalThis.document = doc;
globalThis.window = globalThis;
globalThis.HTMLElement = StubNode;
globalThis.HTMLIFrameElement = class {};
globalThis.Node = StubNode;
globalThis.addEventListener ??= () => {};
globalThis.removeEventListener ??= () => {};
globalThis.dispatchEvent ??= () => true;
globalThis.location ??= { href: "http://127.0.0.1/hub/guides", pathname: "/hub/guides" };
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

let server;
let i18nMod;
let liveMod;
let authMod;
let guidesMod;
let viewerMod;
let guidesData;
let loginMod;
let plexMod;
let apiMod;
let DeviceFrame;
let mounted = null;
const realFetch = globalThis.fetch;

before(async () => {
  server = await createServer({
    root: frontendDir,
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "silent",
  });
  const load = (p) => server.ssrLoadModule(p);
  i18nMod = await load("/src/i18n.ts");
  liveMod = await load("/src/components/LiveAnnouncer.tsx");
  authMod = await load("/src/auth.tsx");
  apiMod = await load("/src/api.ts");
  guidesData = await load("/src/data/guidesIndex.ts");
  viewerMod = await load("/src/pages/guides/InteractiveGuideViewer.tsx");
  guidesMod = await load("/src/pages/Guides.tsx");
  plexMod = await load("/src/hooks/usePlexSignIn.ts");
  loginMod = await load("/src/pages/Login.tsx");
  DeviceFrame = (await load("/src/components/DeviceFrame.tsx")).default;
  await i18nMod.default.changeLanguage("en");
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ detail: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
});

afterEach(async () => {
  if (mounted) {
    await act(async () => mounted.root.unmount());
    doc.body.removeChild(mounted.host);
    mounted = null;
  }
  doc.activeElement = doc.body;
});

after(async () => {
  globalThis.fetch = realFetch;
  await server?.close();
});

const settle = (ms = 15) => act(async () => new Promise((r) => setTimeout(r, ms)));

async function mount(element) {
  const host = doc.body.appendChild(doc.createElement("div"));
  const root = createRoot(host);
  mounted = { host, root };
  await act(async () => root.render(element));
  await settle();
  return host;
}

let navigateTo;
function NavigateProbe() {
  navigateTo = useNavigate();
  return null;
}

/** The app's shared pane around a routed page, as Layout and App render it. */
async function mountRouted(url, routes) {
  const h = React.createElement;
  const host = await mount(
    h(I18nextProvider, { i18n: i18nMod.default },
      h(MemoryRouter, { initialEntries: [url] },
        h(liveMod.LiveAnnouncerProvider, null,
          h(authMod.AuthProvider, null,
            h(NavigateProbe),
            h("main", { id: "main-content", tabIndex: -1, className: "overflow-y-auto" },
              h(Routes, null, ...routes.map(([p, el]) => h(Route, { key: p, path: p, element: el })))))))),
  );
  return { host, pane: doc.getElementById("main-content") };
}

const buttonWith = (root, text) =>
  find(root, (n) =>
    n.tagName === "BUTTON" &&
    (n.textContent.includes(text) || n.getAttribute("aria-label") === text));

async function click(button) {
  assert.ok(button, "button to click must exist");
  button.focus();
  await act(async () => {
    button.dispatchEvent({ type: "click", bubbles: true, button: 0 });
  });
  await settle();
}

describe("DeviceFrame lightbox and TV chin", () => {
  it("puts the close button in a header row above the preview, never over it", async () => {
    for (const lang of ["en", "el"]) {
      const host = await mount(
        React.createElement(DeviceFrame, { deviceType: "tv", scene: "tv-quality-3", lang }),
      );
      await click(buttonWith(host, lang === "el" ? "Μεγέθυνση" : "Expand"));

      const dialog = find(doc.body, (n) => n.getAttribute("role") === "dialog");
      const close = buttonWith(dialog, lang === "el" ? "Κλείσιμο" : "Close");
      const [header, preview] = dialog.children;
      assert.ok(header.contains(close), "close button must lead the dialog in its own row");
      assert.ok(classes(header).has("shrink-0"));
      assert.ok(find(preview, (n) => n.getAttribute("role") === "img"), "preview must follow it");
      for (let el = close; el !== dialog; el = el.parentNode) {
        assert.ok(!classes(el).has("absolute") && !classes(el).has("fixed"), "must stay in flow");
      }
      assert.ok(classes(close).has("h-11") && classes(close).has("w-11"), "44px tap target");

      await click(close);
      assert.equal(find(doc.body, (n) => n.getAttribute("role") === "dialog"), null);
      await act(async () => mounted.root.unmount());
      doc.body.removeChild(mounted.host);
      mounted = null;
    }
  });

  it("wraps a long Greek chin label without squeezing the expand button", async () => {
    const label = "Ρυθμίσεις αναπαραγωγής και ποιότητας βίντεο";
    const host = await mount(
      React.createElement(DeviceFrame, {
        deviceType: "tv", scene: "tv-quality-3", highlightLabel: label, lang: "el",
      }),
    );
    const button = buttonWith(host, "Μεγέθυνση");
    const chin = button.parentNode;
    const text = find(chin, (n) => n.tagName === "SPAN" && n.textContent === label);
    assert.ok(classes(chin).has("flex-wrap"));
    assert.ok(classes(button).has("shrink-0") && classes(button).has("whitespace-nowrap"));
    assert.ok(classes(text).has("min-w-0") && classes(text).has("[overflow-wrap:anywhere]"));
    assert.ok(!classes(text).has("truncate"));
    assert.ok(classes(text.parentNode).has("min-w-0") && classes(text.parentNode).has("max-w-full"));
  });
});

describe("Guide walkthrough", () => {
  async function mountViewer(query = "?device=tv&step=1") {
    const guide = guidesData.getGuideIndexById("playback-quality");
    const { host, pane } = await mountRouted(`/guides/${guide.id}${query}`, [
      ["/guides/:guideId", React.createElement(viewerMod.default, {
        guide, lang: "en", signedIn: false, pageClass: "", backTarget: "/guides",
        loadGuideContent: guidesData.loadGuideContent,
        parseStepParam: guidesMod.parseStepParam,
      })],
    ]);
    for (let i = 0; i < 50 && !buttonWith(host, i18nMod.en.guides.nextStep); i++) await settle();
    return { host, pane };
  }
  const active = () => doc.activeElement;

  it("leaves focus alone when a deep link finishes loading", async () => {
    await mountViewer();
    assert.equal(active(), doc.body);
  });

  it("wraps the step header between its counter and the device name", async () => {
    const { host } = await mountViewer();
    const counter = find(host, (n) => n.tagName === "SPAN" && n.textContent === "Step 1 of 3");
    const row = counter.parentNode;
    const device = row.children[1];
    assert.ok(classes(row).has("flex-wrap"));
    assert.ok(classes(counter).has("shrink-0"));
    assert.ok(classes(device).has("min-w-0") && classes(device).has("max-w-full"));
    assert.ok(!classes(device.children[0]).has("truncate"));
  });

  it("moves focus to the new heading and the pane to its top on every step", async () => {
    const { host, pane } = await mountViewer();
    const g = i18nMod.en.guides;
    const heading = () => find(host, (n) => n.tagName === "H2" && n.getAttribute("tabindex") === "-1");
    const move = async (button) => {
      const before = heading();
      pane.scrollTop = 400;
      await click(button);
      assert.equal(pane.scrollTop, 0, "pane must return to its top");
      assert.notEqual(heading(), before, "a new heading must be shown");
      assert.equal(active(), heading(), "focus must land on the new heading");
    };
    await move(buttonWith(host, g.nextStep));
    // Back on step 1 the Previous button is disabled, which alone would lose focus.
    await move(buttonWith(host, g.previous));
    await move(buttonWith(host, g.nextStep));
    await move(buttonWith(host, g.nextStep));
    await move(buttonWith(host, g.finishGuide));
    assert.equal(heading().textContent, g.celebrationTitle);
    await move(buttonWith(host, g.reviewSteps));
  });

  it("resets the pane when the step changes from outside the walkthrough", async () => {
    const { pane } = await mountViewer();
    pane.scrollTop = 400;
    await act(async () => navigateTo("?device=tv&step=2", { replace: true }));
    await settle();
    assert.equal(pane.scrollTop, 0);
  });

  it("keeps focus on the device button that was pressed", async () => {
    const { host, pane } = await mountViewer();
    const pill = find(host, (n) => n.getAttribute("aria-pressed") === "false");
    pane.scrollTop = 400;
    await click(pill);
    assert.equal(pill.getAttribute("aria-pressed"), "true");
    assert.equal(active(), pill);
    assert.equal(pane.scrollTop, 0);
  });
});

describe("Guides wizard", () => {
  const routes = () => [["/guides", React.createElement(guidesMod.default)]];

  it("moves focus to the device list and back to the chosen issue, from the top", async () => {
    const { host, pane } = await mountRouted("/guides", routes());
    assert.equal(doc.activeElement, doc.body, "first load must not take focus");
    const title = guidesData.getGuideIndexById("playback-quality").title.en;

    pane.scrollTop = 300;
    await click(buttonWith(host, title));
    assert.equal(doc.activeElement.getAttribute("role"), "group");
    assert.equal(doc.activeElement.getAttribute("aria-label"), i18nMod.en.guides.wizardStep2Title);
    assert.equal(pane.scrollTop, 0);

    pane.scrollTop = 300;
    await click(buttonWith(host, i18nMod.en.nav.guides));
    assert.equal(doc.activeElement, buttonWith(host, title));
    assert.equal(pane.scrollTop, 0);
  });

  it("recovers focus when browser history changes the wizard step", async () => {
    const { host } = await mountRouted("/guides", routes());
    await click(buttonWith(host, guidesData.getGuideIndexById("playback-quality").title.en));
    find(host, (n) => n.tagName === "BUTTON" && classes(n).has("row")).focus();
    await act(async () => navigateTo(-1));
    await settle();
    assert.notEqual(doc.activeElement, doc.body);
    assert.ok(host.contains(doc.activeElement));
  });

  it("Layout resets the shared pane on every pathname, without smooth scrolling", () => {
    assert.match(
      readSrc("components/Layout.tsx"),
      /mainRef\.current\?\.scrollTo\(\{ top: 0 \}\);\s*\}, \[location\.pathname\]\);/,
    );
    for (const file of ["pages/Guides.tsx", "pages/guides/InteractiveGuideViewer.tsx"]) {
      assert.doesNotMatch(readSrc(file), /behavior:\s*"smooth"/);
    }
  });
});

describe("Account profile card", () => {
  it("lets an unbroken username wrap instead of overflowing", () => {
    const match = readSrc("pages/Account.tsx").match(/<p className="([^"]+)">\s*\{user\?\.username\}/);
    assert.ok(match);
    const names = match[1].split(" ");
    // `break-words` alone does not shrink a flex item below its longest word.
    for (const name of ["min-w-0", "max-w-full", "[overflow-wrap:anywhere]"]) {
      assert.ok(names.includes(name), `username must have ${name}`);
    }
  });
});

describe("Plex sign-in retry countdown", () => {
  it("rounds up to whole seconds and stops at zero", () => {
    assert.equal(plexMod.secondsUntil(10_000, 0), 10);
    assert.equal(plexMod.secondsUntil(10_000, 9_001), 1);
    assert.equal(plexMod.secondsUntil(10_000, 10_000), 0);
    assert.equal(plexMod.secondsUntil(10_000, 99_000), 0);
  });

  it("counts down on screen, is spoken once, and cleans up", async () => {
    const real = {
      now: Date.now, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval,
      startLogin: apiMod.api.startLogin,
    };
    const ticks = new Map();
    let nextId = 1;
    let now = real.now();
    Date.now = () => now;
    globalThis.setInterval = (fn, ms, ...rest) => {
      if (ms !== plexMod.COUNTDOWN_TICK_MS) return real.setInterval(fn, ms, ...rest);
      const id = `tick-${nextId++}`;
      ticks.set(id, fn);
      return id;
    };
    globalThis.clearInterval = (id) => { if (!ticks.delete(id)) real.clearInterval(id); };
    apiMod.api.startLogin = async () => {
      throw new apiMod.ApiError(503, "breaker", "service_temporarily_unavailable", 5);
    };
    const advance = (ms) => act(async () => {
      now += ms;
      for (const fn of [...ticks.values()]) fn();
    });
    const setVisibility = (state) => act(async () => {
      doc.visibilityState = state;
      doc.dispatchEvent({ type: "visibilitychange" });
    });

    try {
      const { host } = await mountRouted("/login", [["/login", React.createElement(loginMod.default)]]);
      const login = i18nMod.en.login;
      const retryText = (s) => login.serverUnavailableRetry.replace("{{seconds}}", String(s));
      const live = find(host, (n) => n.getAttribute("data-live-announcer") === "assertive");
      const spoken = [];
      const shows = (text) => findAll(host, (n) => n.tagName === "P" && n.textContent === text).length === 1;

      await click(buttonWith(host, login.signIn));
      assert.ok(shows(retryText(5)));
      assert.equal(live.textContent, retryText(5));

      // LiveAnnouncer clears the region before each message, so every
      // announcement, even a repeat, inserts a new text node.
      const insert = live.insertBefore;
      live.insertBefore = function (child, ref) {
        spoken.push(child.nodeValue);
        return insert.call(this, child, ref);
      };

      for (const left of [4, 3]) {
        await advance(1000);
        assert.ok(shows(retryText(left)), `must show ${left}s`);
      }
      await setVisibility("hidden");
      assert.equal(ticks.size, 0, "must not tick in the background");
      now += 1000;
      await setVisibility("visible");
      assert.ok(shows(retryText(2)), "must catch up on return");
      assert.equal(ticks.size, 1, "exactly one timer after returning");

      await advance(2000);
      assert.ok(shows(login.serverUnavailable));
      assert.equal(ticks.size, 0, "must stop at zero");
      await settle();
      assert.equal(spoken.length, 0, "ticks must not be announced");
      assert.equal(live.textContent, retryText(5));

      // A retry that fails again starts over and is announced again.
      await click(buttonWith(host, login.signIn));
      assert.ok(shows(retryText(5)));
      assert.deepEqual(spoken, [retryText(5)]);
      assert.equal(ticks.size, 1);

      await act(async () => mounted.root.unmount());
      doc.body.removeChild(mounted.host);
      mounted = null;
      assert.equal(ticks.size, 0, "must clear on unmount");
    } finally {
      Date.now = real.now;
      globalThis.setInterval = real.setInterval;
      globalThis.clearInterval = real.clearInterval;
      apiMod.api.startLogin = real.startLogin;
      doc.visibilityState = "visible";
    }
  });
});
