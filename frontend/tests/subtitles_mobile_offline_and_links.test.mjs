import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { createServer } from "vite";

// Subtitles page: poster shelf geometry, localized reason codes, wrapping card
// actions, offline snapshots, deep links, cached searches and the Ask AI guard.

const { act } = React;
const pageSrc = fs.readFileSync("./src/pages/Subtitles.tsx", "utf8");
const pickerSrc = fs.readFileSync("./src/pages/subtitles/SubtitleLibraryPicker.tsx", "utf8");

// --- Minimal DOM: just enough for react-dom to mount the page --------------

class StubNode {
  constructor(nodeType, tagName, doc) {
    this.nodeType = nodeType;
    this.tagName = this.nodeName = tagName.toUpperCase();
    this.namespaceURI = "http://www.w3.org/1999/xhtml";
    this.childNodes = [];
    this.parentNode = null;
    this.ownerDocument = doc;
    this.attributes = new Map();
    this.style = { setProperty() {}, removeProperty() {} };
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
    this.dataset = {};
    this.text = "";
    this.isConnected = true;
    this.scrollLeft = this.scrollWidth = this.clientWidth = 0;
  }
  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  get parentElement() {
    return this.parentNode;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes.at(-1) ?? null;
  }
  get nextSibling() {
    const all = this.parentNode?.childNodes ?? [];
    return all[all.indexOf(this) + 1] ?? null;
  }
  get textContent() {
    return this.nodeType === 3 ? this.text : this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(value) {
    if (this.nodeType === 3) {
      this.text = String(value ?? "");
      return;
    }
    this.childNodes = [];
    if (value) this.appendChild(this.ownerDocument.createTextNode(value));
  }
  get nodeValue() {
    return this.text;
  }
  set nodeValue(value) {
    this.text = String(value ?? "");
  }
  appendChild(child) {
    return this.insertBefore(child, null);
  }
  insertBefore(child, ref) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    const index = ref ? this.childNodes.indexOf(ref) : -1;
    if (index === -1) this.childNodes.push(child);
    else this.childNodes.splice(index, 0, child);
    return child;
  }
  removeChild(child) {
    this.childNodes = this.childNodes.filter((n) => n !== child);
    child.parentNode = null;
    return child;
  }
  contains(node) {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name) {
    return this.attributes.has(name);
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  closest() {
    return null;
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  addEventListener() {}
  removeEventListener() {}
  focus() {}
  blur() {}
  scrollTo() {}
  scrollIntoView() {}
}

class StubElement extends StubNode {}

function createStubDocument() {
  const doc = {
    nodeType: 9,
    hidden: false,
    visibilityState: "visible",
    activeElement: null,
    createElement: (tag) => new StubElement(1, tag, doc),
    createElementNS: (_ns, tag) => new StubElement(1, tag, doc),
    createTextNode(text) {
      const node = new StubNode(3, "#text", doc);
      node.text = String(text ?? "");
      return node;
    },
    createComment: () => new StubNode(8, "#comment", doc),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = doc.createElement("html");
  doc.head = doc.createElement("head");
  doc.body = doc.createElement("body");
  return doc;
}

function memoryStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
    clear: () => map.clear(),
  };
}

let online = true;
const doc = createStubDocument();
const storage = memoryStorage();
const nav = {
  get onLine() {
    return online;
  },
  userAgent: "test",
  maxTouchPoints: 0,
};
const media = { matches: false, addEventListener() {}, removeEventListener() {} };
class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const winListeners = new Map();

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
Object.defineProperty(globalThis, "navigator", { configurable: true, value: nav });
Object.assign(globalThis, {
  document: doc,
  localStorage: storage,
  sessionStorage: memoryStorage(),
  HTMLElement: StubElement,
  HTMLIFrameElement: class extends StubElement {},
  Element: StubElement,
  Node: StubNode,
  ResizeObserver: Observer,
  IntersectionObserver: Observer,
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
});
globalThis.window = {
  document: doc,
  navigator: nav,
  localStorage: storage,
  sessionStorage: globalThis.sessionStorage,
  HTMLElement: StubElement,
  HTMLIFrameElement: globalThis.HTMLIFrameElement,
  ResizeObserver: Observer,
  IntersectionObserver: Observer,
  location: { pathname: "/", search: "", hash: "", origin: "http://localhost" },
  history: { state: null, pushState() {}, replaceState() {}, back() {} },
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (id) => globalThis.clearInterval(id),
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
  getComputedStyle: () => ({ getPropertyValue: () => "" }),
  matchMedia: () => media,
  scrollTo() {},
  addEventListener(type, fn) {
    if (!winListeners.has(type)) winListeners.set(type, new Set());
    winListeners.get(type).add(fn);
  },
  removeEventListener: (type, fn) => winListeners.get(type)?.delete(fn),
  dispatchEvent(event) {
    for (const fn of [...(winListeners.get(event.type) ?? [])]) fn(event);
    return true;
  },
};

let server;
let i18n;
let apiMod;
let authMod;
let storeMod;
let subs;

before(async () => {
  server = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "silent",
  });
  i18n = (await server.ssrLoadModule("./src/i18n.ts")).default;
  apiMod = await server.ssrLoadModule("./src/api.ts");
  authMod = await server.ssrLoadModule("./src/auth.tsx");
  storeMod = await server.ssrLoadModule("./src/utils/offlineStore.ts");
  subs = await server.ssrLoadModule("./src/pages/Subtitles.tsx");
  // Lazy chunks: load ahead so Suspense settles within a flush.
  await server.ssrLoadModule("./src/components/Sheet.tsx");
  await server.ssrLoadModule("./src/pages/subtitles/SubtitleLibraryPicker.tsx");
});

after(async () => {
  await server?.close();
});

// --- Fake backend -----------------------------------------------------------

const user = {
  id: 7,
  username: "maria",
  email: null,
  avatar_url: null,
  role: "user",
  locale: "en",
  can_request: true,
};

function makeRequest(overrides = {}) {
  return {
    id: 12,
    title: "Interstellar",
    media_type: "movie",
    year: 2014,
    status: "translating",
    stage: "translating",
    progress: 40,
    done: 0,
    total: 1,
    can_cancel: true,
    whole_show: false,
    season: null,
    seasons: [],
    retranslate: false,
    unseen: false,
    throughput: { reason: null, paused_until: null },
    error: null,
    logs: [],
    episodes: [],
    poster: null,
    ...overrides,
  };
}

const severance = {
  key: "movie:1",
  title: "Severance",
  media_type: "movie",
  year: 2022,
  tmdb_id: 1,
  tvdb_id: null,
  poster: null,
  seasons: [],
};

let calls;
let routes;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(async () => {
  online = true;
  storage.clear();
  apiMod.clearApiCache();
  await i18n.changeLanguage("en");
  calls = [];
  routes = {
    "/auth/me": () => json(user),
    "/subtitles/me": () => json({ configured: true, language: "el", requests: [] }),
    "/subtitles/recent": () => json({ items: [] }),
    "/subtitles/search": () => json({ candidates: [severance] }),
    "/subtitles/lookup": () => json({ media_type: "movie", title: "", episodes: [], seasons: [] }),
  };
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace(/^.*?\/api/, "").replace(/\?.*$/, "");
    calls.push({ path, body: init?.body ? JSON.parse(init.body) : null });
    if (!online) throw new TypeError("Failed to fetch");
    return routes[path] ? routes[path]() : json({});
  };
});

const callsTo = (path) => calls.filter((c) => c.path === path).length;

async function settle(ms = 40) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function mount(entry) {
  authMod.setSignedInHint(true);
  storeMod.saveOfflineUser(user);
  const view = { url: null, navigations: [] };
  function Probe() {
    const location = useLocation();
    view.url = location.pathname + location.search + location.hash;
    React.useEffect(() => {
      view.navigations.push({ path: location.pathname, state: location.state });
    }, [location]);
    return null;
  }
  const h = React.createElement;
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      h(
        I18nextProvider,
        { i18n },
        h(
          MemoryRouter,
          { initialEntries: [entry] },
          h(
            authMod.AuthProvider,
            null,
            h(Probe),
            h(
              Routes,
              null,
              h(Route, { path: "/subtitles", element: h(subs.default) }),
              h(Route, { path: "*", element: h("p", null, "CHAT") }),
            ),
          ),
        ),
      ),
    );
  });
  await settle();
  view.text = () => doc.body.textContent;
  view.html = () => {
    const out = [];
    const walk = (n) => {
      if (n.nodeType === 1) out.push(`${n.className ?? ""} ${n.getAttribute("class") ?? ""}`);
      n.childNodes.forEach(walk);
    };
    walk(container);
    return out.join("\n");
  };
  view.button = (label) => {
    let found = null;
    const walk = (n) => {
      if (n.tagName === "BUTTON" && n.textContent.includes(label)) found ??= n;
      n.childNodes.forEach(walk);
    };
    walk(doc.body);
    return found && found[Object.keys(found).find((k) => k.startsWith("__reactProps$"))];
  };
  view.unmount = async () => {
    await act(async () => root.unmount());
    doc.body.childNodes = [];
  };
  return view;
}

async function setOnline(next) {
  online = next;
  await act(async () => {
    window.dispatchEvent({ type: next ? "online" : "offline" });
  });
  await settle();
}

async function withPage(entry, run) {
  const view = await mount(entry);
  try {
    await run(view);
  } finally {
    await view.unmount();
  }
}

function saveSnapshot(path, data) {
  storeMod.saveOfflineUser(user);
  assert.equal(storeMod.saveOfflineApiResponse(path, data), true, `snapshot for ${path} must save`);
}

function renderCard(request, props = {}) {
  const noop = () => {};
  return renderToStaticMarkup(
    React.createElement(
      I18nextProvider,
      { i18n },
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(subs.RequestCard, {
          request,
          offline: false,
          onRetry: noop,
          onCancel: noop,
          onAskAi: noop,
          onOpenActions: noop,
          ...props,
        }),
      ),
    ),
  );
}

// --- Tests ------------------------------------------------------------------

describe("recently watched shelf", () => {
  const shelf = pageSrc.slice(
    pageSrc.indexOf("Recently watched quick-pick"),
    pageSrc.indexOf("The user's own requests"),
  );

  it("clamps titles with a working -webkit-box, aligns posters and pads snap edges", () => {
    assert.doesNotMatch(shelf, /line-clamp-\d[^"]*\bblock\b|\bblock\b[^"]*line-clamp-\d/);
    assert.match(shelf, /line-clamp-2 [^"]*\[overflow-wrap:anywhere\][^"]*">\s*\{item\.title\}/);
    assert.match(shelf, /scrollClassName="[^"]*\bitems-start\b/);
    assert.match(shelf, /scrollClassName="[^"]*\bscroll-px-5\b[^"]*\bsm:scroll-px-6\b[^"]*\blg:scroll-px-8\b/);
  });

  it("scales card width with Dynamic Type", () => {
    assert.match(shelf, /w-\[calc\(118px\*var\(--dt,1\)\)\][^`]*sm:w-\[calc\(132px\*var\(--dt,1\)\)\]/);
  });
});

describe("reason codes", () => {
  it("maps every known code to a string that exists in EN and EL", () => {
    for (const key of Object.values(subs.SUBTITLE_REASON_KEYS)) {
      for (const lng of ["en", "el"]) assert.ok(i18n.exists(key, { lng }), `${key} (${lng})`);
    }
  });

  it("localizes known codes, prefixed codes and codes inside a message", async () => {
    for (const lng of ["en", "el"]) {
      const t = i18n.getFixedT(lng);
      const expected = {
        no_english_subs: "subtitles.reason.no_source_language",
        timeout: "common.requestTimeout",
        whisper_timeout: "common.requestTimeout",
        omnisub_timeout: "common.requestTimeout",
        rate_limited: "chat.errors.confirm_rate_limited",
        not_found: "chat.errors.subtitle_request_not_found",
        unavailable: "subtitles.errors.service_temporarily_unavailable",
        omnisub_unreachable: "subtitles.errors.upstream_unavailable",
        unavailable_probe_failed: "subtitles.reason.probe_failed",
        "NO-SUBTITLES": "subtitles.reason.no_subtitles",
        "Job failed: no_source_language": "subtitles.reason.no_source_language",
      };
      for (const [code, key] of Object.entries(expected)) {
        assert.equal(subs.describeSubtitleError(code, t), t(key), `${code} (${lng})`);
      }
    }
  });

  it("never leaks unknown codes but keeps readable sentences", () => {
    const t = i18n.getFixedT("el");
    for (const raw of ["weird_internal_code", "omnisub_x9_boom", "E_FAIL", "constructor", "Job: some_new_code"]) {
      assert.equal(subs.describeSubtitleError(raw, t), t("common.error"), raw);
    }
    assert.equal(subs.describeSubtitleError("The disk is full.", t), "The disk is full.");
    assert.equal(subs.describeSubtitleError("  ", t), null);
  });

  it("prefers the episode's code over the English sentence built from it", () => {
    const t = i18n.getFixedT("el");
    const sentence = "The file has no subtitles at all to translate from.";
    const episode = { season: 1, episode: 1, state: "unavailable", detail: "no_subtitles", error: sentence };
    assert.equal(
      subs.resolveRequestError(makeRequest({ error: sentence, episodes: [episode] }), t),
      t("subtitles.reason.no_subtitles"),
    );
    // WaitNote already localizes a stalled queue.
    assert.equal(
      subs.resolveRequestError(
        makeRequest({ error: "The owner has paused translations.", throughput: { reason: "paused" } }),
        t,
      ),
      null,
    );
  });

  it("renders no raw code anywhere on the card", async () => {
    for (const lng of ["en", "el"]) {
      await i18n.changeLanguage(lng);
      const html = renderCard(
        makeRequest({
          media_type: "show",
          season: 1,
          status: "failed",
          error: "omnisub_strange_failure",
          episodes: [
            { season: 1, episode: 1, state: "failed", detail: "brand_new_code", error: null },
            { season: 1, episode: 2, state: "failed", detail: null, error: "no_english_subs" },
          ],
        }),
      );
      assert.doesNotMatch(html, /omnisub_strange_failure|brand_new_code|no_english_subs/);
      assert.ok(html.includes(i18n.t("common.error")));
      assert.ok(html.includes(i18n.t("subtitles.reason.no_source_language")));
    }
  });
});

describe("narrow layouts", () => {
  it("lets card actions wrap at their natural width", () => {
    const html = renderCard(makeRequest({ status: "failed", stage: "failed" }));
    assert.match(html, /flex flex-wrap items-stretch gap-2\.5/);
    const buttons = html.match(/<button[^>]*class="btn [^"]*"/g);
    assert.equal(buttons.length, 2);
    for (const b of buttons) {
      // flex-1 has a zero basis, so the row would squeeze instead of wrapping.
      assert.match(b, /\bflex-auto\b/);
      assert.doesNotMatch(b, /\bflex-1\b/);
    }
  });

  it("gives picker titles a floor so badges wrap below them", () => {
    assert.match(pickerSrc, /TITLE_FLOOR = "min-w-\[min\(100%,calc\(9rem\*var\(--dt,1\)\)\)\] flex-1"/);
    assert.equal((pickerSrc.match(/\$\{TITLE_FLOOR\}/g) ?? []).length, 2);
    assert.match(pickerSrc, /line-clamp-2 text-body \[overflow-wrap:anywhere\][\s\S]{0,120}\{episode\.title\}/);
    assert.match(pickerSrc, /row row-press min-w-0 flex-1/);
  });
});

describe("offline", () => {
  const working = makeRequest({
    media_type: "show",
    season: 1,
    episodes: [{ season: 1, episode: 1, state: "translating", detail: null, error: null }],
  });

  it("stops live motion on the card", () => {
    const live = renderCard(working);
    assert.match(live, /progress-shimmer/);
    assert.match(live, /animate-spin/);
    const saved = renderCard(working, { offline: true });
    assert.doesNotMatch(saved, /progress-shimmer|animate-spin|ring-accent/);
    assert.match(saved, /\[&amp;_\.dot-live\]:hidden/);
  });

  it("hydrates the saved requests and shelf on a cold offline start", async () => {
    saveSnapshot("/subtitles/me", { configured: true, language: "el", requests: [working] });
    saveSnapshot("/subtitles/recent", { items: [severance] });
    online = false;
    await withPage("/subtitles", (view) => {
      assert.ok(view.text().includes("Interstellar"));
      assert.ok(view.text().includes("Severance"));
      assert.ok(view.text().includes("Saved snapshot"));
      assert.doesNotMatch(view.html(), /progress-shimmer|\bskeleton\b/);
    });
  });

  it("keeps the list when the connection drops", async () => {
    routes["/subtitles/me"] = () => json({ configured: true, language: "el", requests: [working] });
    await withPage("/subtitles", async (view) => {
      assert.ok(view.text().includes("Interstellar"));
      await setOnline(false);
      assert.ok(view.text().includes("Interstellar"));
      assert.ok(view.text().includes("Saved snapshot"));
    });
  });
});

describe("deep links", () => {
  it("parses request ids from the query and hash", () => {
    const parse = (query, hash = "") =>
      subs.parseSubtitleRequestLink(new URLSearchParams(query), hash);
    assert.equal(parse("request=12"), 12);
    assert.equal(parse("id=12"), 12);
    assert.equal(parse("", "#request-12"), 12);
    assert.equal(parse("", "#12"), 12);
    for (const bad of ["", "id=abc", "id=-1", "id=0", "request=1.5"]) assert.equal(parse(bad), null, bad);
    assert.equal(parse("", "#top"), null);
  });

  for (const entry of ["/subtitles?request=12", "/subtitles?id=12", "/subtitles#request-12"]) {
    it(`opens ${entry} from the saved snapshot while offline`, async () => {
      saveSnapshot("/subtitles/me", { configured: true, language: "el", requests: [makeRequest()] });
      online = false;
      await withPage(entry, (view) => {
        assert.ok(view.text().includes("Interstellar · Actions"), view.text());
        assert.equal(view.url, "/subtitles");
      });
    });
  }

  it("fetches a linked request that is not in the list", async () => {
    routes["/subtitles/99"] = () => json({ request: makeRequest({ id: 99, title: "Dune" }) });
    await withPage("/subtitles?request=99", (view) => {
      assert.equal(callsTo("/subtitles/99"), 1);
      assert.ok(view.text().includes("Dune · Actions"));
      assert.equal(view.url, "/subtitles");
    });
  });

  it("follows a title link and clears it from the URL", async () => {
    await withPage("/subtitles?title=Severance&type=movie", (view) => {
      assert.equal(callsTo("/subtitles/search"), 1);
      assert.equal(callsTo("/subtitles/lookup"), 1);
      assert.equal(view.url, "/subtitles");
    });
  });

  it("holds a title link while offline and follows it after reconnecting", async () => {
    online = false;
    await withPage("/subtitles?title=Severance&type=movie", async (view) => {
      assert.equal(callsTo("/subtitles/search"), 0);
      assert.equal(view.url, "/subtitles?title=Severance&type=movie");
      await setOnline(true);
      await settle(100);
      assert.equal(callsTo("/subtitles/search"), 1);
      assert.equal(view.url, "/subtitles");
    });
  });
});

describe("search cache", () => {
  it("Retry after a failed search asks the server again", async () => {
    routes["/subtitles/search"] = () => json({ detail: "boom" }, 500);
    await withPage("/subtitles?title=Severance&type=movie", async (view) => {
      assert.ok(view.text().includes(i18n.t("subtitles.searchFailed")));
      routes["/subtitles/search"] = () => json({ candidates: [severance] });
      await act(async () => view.button("Retry").onClick());
      await settle();
      assert.equal(callsTo("/subtitles/search"), 2);
      assert.ok(!view.text().includes(i18n.t("subtitles.searchFailed")));
      assert.ok(view.text().includes("Severance"));
    });
  });

  it("peeks the cache first and bypasses it only on a forced retry", () => {
    assert.match(
      pageSrc,
      /const cached = !isForcedRetry\s*\? peekApiCache<SubtitleSearch>\(searchSubtitleTitlesCacheKey\(trimmed\)\)/,
    );
    assert.match(
      pageSrc,
      /searchSubtitleTitles\(trimmed, \{\s*signal: controller\.signal,\s*force: isForcedRetry,\s*revalidate: "await",\s*\}\)/,
    );
    assert.match(pickerSrc, /searchError && !searching && \(\s*<InlineErrorBanner message=\{searchError\} onRetry=\{onRetrySearch\}/);
  });
});

describe("Ask AI", () => {
  const stalled = makeRequest({ status: "paused", stage: "paused", throughput: { reason: "stopped" } });

  it("shows a busy, disabled button while in flight", () => {
    const html = renderCard(stalled, { askingAi: true });
    const button = html.match(/<button[^>]*btn-tinted[^>]*>/)[0];
    assert.match(button, /disabled=""/);
    assert.match(button, /aria-busy="true"/);
    assert.doesNotMatch(renderCard(stalled), /aria-busy/);
  });

  it("opens the chat once however often it is tapped", async () => {
    let release;
    routes["/subtitles/me"] = () => json({ configured: true, language: "el", requests: [stalled] });
    routes["/subtitles/12"] = () =>
      new Promise((resolve) => {
        release = () => resolve(json({ request: { ...stalled, logs: ["log"] } }));
      });
    await withPage("/subtitles", async (view) => {
      const tap = view.button(i18n.t("subtitles.askAi")).onClick;
      await act(async () => {
        tap();
        tap();
      });
      assert.equal(view.button(i18n.t("subtitles.askAi")).disabled, true);
      await act(async () => tap());
      assert.equal(callsTo("/subtitles/12"), 1);
      await act(async () => release());
      await settle();
      const opened = view.navigations.filter((n) => n.path === "/");
      assert.equal(opened.length, 1);
      assert.equal(opened[0].state.subtitleRequestId, 12);
    });
  });
});
