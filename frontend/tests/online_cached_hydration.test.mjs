import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import React from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { createServer } from "vite";

// Regression tests for synchronous cached-user hydration on returning online visits,
// background /api/auth/me revalidation, 401 session-expired recovery, pending offline
// locale sync, demoted-admin redirect, and transient error resilience.

function createMemoryStorage() {
  const store = new Map();
  return {
    get length() {
      return store.size;
    },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      store.set(String(k), String(v));
    },
    removeItem: (k) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };
}

class StubNode {
  constructor(nodeType, tagName = "") {
    this.nodeType = nodeType;
    this.tagName = tagName;
    this.nodeName = tagName;
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.style = {};
    this._listeners = new Map();
    this.ownerDocument = null;
    this._text = "";
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? this.parentNode.childNodes[i + 1] ?? null : null;
  }
  get textContent() {
    if (this.nodeType === 3) return this._text;
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(val) {
    if (this.nodeType === 3) {
      this._text = String(val ?? "");
    } else {
      this.childNodes = [];
      if (val !== "" && val != null) {
        const textNode = new StubNode(3, "#text");
        textNode._text = String(val);
        textNode.parentNode = this;
        textNode.ownerDocument = this.ownerDocument;
        this.childNodes.push(textNode);
      }
    }
  }
  get nodeValue() {
    return this._text;
  }
  set nodeValue(val) {
    this._text = String(val ?? "");
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    const idx = this.childNodes.indexOf(ref);
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  removeAttribute(name) {
    this.attributes.delete(name);
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  dispatchEvent(event) {
    for (const fn of this._listeners.get(event.type) ?? []) fn(event);
    return true;
  }
  focus() {}
  blur() {}
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
}

class StubHTMLElement extends StubNode {
  constructor(tagName) {
    super(1, tagName.toUpperCase());
    this.className = "";
  }
}

function createStubDocument() {
  const doc = {
    nodeType: 9,
    hidden: false,
    visibilityState: "visible",
    activeElement: null,
    documentElement: new StubHTMLElement("html"),
    body: new StubHTMLElement("body"),
    head: new StubHTMLElement("head"),
    createElement(tag) {
      const el = new StubHTMLElement(tag);
      el.ownerDocument = doc;
      return el;
    },
    createElementNS(_ns, tag) {
      const el = new StubHTMLElement(tag);
      el.ownerDocument = doc;
      return el;
    },
    createTextNode(text) {
      const n = new StubNode(3, "#text");
      n._text = String(text ?? "");
      n.ownerDocument = doc;
      return n;
    },
    createComment(text) {
      const n = new StubNode(8, "#comment");
      n._text = String(text ?? "");
      n.ownerDocument = doc;
      return n;
    },
    querySelector() {
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.body.ownerDocument = doc;
  doc.documentElement.ownerDocument = doc;
  return doc;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: new Headers({ "content-type": "application/json" }),
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

const { act } = React;

const prevWindow = globalThis.window;
const prevDocument = globalThis.document;
const prevLocalStorage = globalThis.localStorage;
const prevSessionStorage = globalThis.sessionStorage;
const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const prevHTMLElement = globalThis.HTMLElement;
const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
const prevFetch = globalThis.fetch;

let navigatorOnline = true;
const windowListeners = new Map();
const stubDoc = createStubDocument();
const localMem = createMemoryStorage();
const sessionMem = createMemoryStorage();

const navStub = {
  get onLine() {
    return navigatorOnline;
  },
  userAgent: "Mozilla/5.0",
  maxTouchPoints: 0,
};

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.document = stubDoc;
globalThis.HTMLElement = StubHTMLElement;
globalThis.HTMLIFrameElement = class StubIFrame extends StubHTMLElement {};
Object.defineProperty(globalThis, "navigator", { configurable: true, value: navStub });
globalThis.localStorage = localMem;
globalThis.sessionStorage = sessionMem;
globalThis.window = {
  HTMLElement: StubHTMLElement,
  HTMLIFrameElement: globalThis.HTMLIFrameElement,
  navigator: navStub,
  localStorage: localMem,
  sessionStorage: sessionMem,
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
  location: { pathname: "/hub/", search: "", hash: "", origin: "http://localhost" },
  matchMedia: () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }),
  addEventListener(type, fn) {
    if (!windowListeners.has(type)) windowListeners.set(type, new Set());
    windowListeners.get(type).add(fn);
  },
  removeEventListener(type, fn) {
    windowListeners.get(type)?.delete(fn);
  },
  dispatchEvent(event) {
    for (const fn of windowListeners.get(event.type) ?? []) fn(event);
    return true;
  },
  scrollTo() {},
};

let server;
let apiMod;
let appConfigMod;
let authMod;
let offlineStoreMod;
let returnPathMod;
let statusBannerMod;
let i18nMod;

const sampleUser = {
  id: 42,
  username: "alice",
  email: "alice@example.com",
  avatar_url: null,
  role: "user",
  locale: "en",
  can_request: true,
};

before(async () => {
  server = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "silent",
  });
  apiMod = await server.ssrLoadModule("./src/api.ts");
  appConfigMod = await server.ssrLoadModule("./src/appConfig.ts");
  authMod = await server.ssrLoadModule("./src/auth.tsx");
  offlineStoreMod = await server.ssrLoadModule("./src/utils/offlineStore.ts");
  returnPathMod = await server.ssrLoadModule("./src/utils/returnPath.ts");
  statusBannerMod = await server.ssrLoadModule("./src/components/StatusBannerSlot.tsx");
  i18nMod = await server.ssrLoadModule("./src/i18n.ts");
});

after(async () => {
  await server?.close();
  globalThis.fetch = prevFetch;
  globalThis.window = prevWindow;
  globalThis.document = prevDocument;
  globalThis.localStorage = prevLocalStorage;
  globalThis.sessionStorage = prevSessionStorage;
  if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
  globalThis.HTMLElement = prevHTMLElement;
  globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
});

beforeEach(async () => {
  navigatorOnline = true;
  localMem.clear();
  sessionMem.clear();
  windowListeners.clear();
  apiMod.clearApiCache();
  appConfigMod.resetAppConfigCache();
  await i18nMod.default.changeLanguage("en");
});

async function mountWithAuth(element, initialEntries = ["/"]) {
  const container = stubDoc.createElement("div");
  stubDoc.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      React.createElement(
        I18nextProvider,
        { i18n: i18nMod.default },
        React.createElement(
          MemoryRouter,
          { initialEntries },
          React.createElement(authMod.AuthProvider, null, element),
        ),
      ),
    );
    await flush();
  });
  return {
    container,
    async unmount() {
      await act(async () => {
        root.unmount();
      });
    },
  };
}

describe("Online cached-user hydration in AuthProvider", () => {
  it("hydrates returning online users immediately with loading=false and preserves user identity when /api/auth/me confirms unchanged profile", async () => {
    authMod.setSignedInHint(true);
    offlineStoreMod.saveOfflineUser(sampleUser);

    const meGate = createDeferred();
    let meCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/auth/me")) {
        meCalls += 1;
        await meGate.promise;
        return jsonResponse({ ...sampleUser }, 200);
      }
      return jsonResponse({}, 200);
    };

    const snapshots = [];
    function Probe() {
      const auth = authMod.useAuth();
      snapshots.push({ loading: auth.loading, user: auth.user, offline: auth.offline });
      return React.createElement("div", null, auth.loading ? "SPLASH" : `SHELL:${auth.user?.username}`);
    }

    const mounted = await mountWithAuth(React.createElement(Probe));
    try {
      // Before GET /api/auth/me resolves: shell is mounted immediately with cached user.
      assert.equal(meCalls, 1, "Background refresh() must call GET /api/auth/me");
      assert.equal(snapshots[0].loading, false, "Returning online visit must start with loading=false");
      assert.equal(snapshots[0].offline, false);
      assert.equal(snapshots[0].user?.username, "alice");
      assert.equal(mounted.container.textContent, "SHELL:alice");

      const hydratedUserRef = snapshots[0].user;
      const rendersBeforeResolve = snapshots.length;

      // Resolve GET /api/auth/me with identical profile fields.
      await act(async () => {
        meGate.resolve();
        await flush();
      });

      // Loading never flickered to true and user reference stayed stable (no unnecessary re-render).
      assert.equal(
        snapshots.some((s) => s.loading === true),
        false,
        "loading must never turn true during background revalidation",
      );
      assert.equal(snapshots.at(-1).user, hydratedUserRef, "unchanged profile must preserve user reference");
      assert.equal(snapshots.length, rendersBeforeResolve, "unchanged profile must not trigger redundant re-renders");
    } finally {
      await mounted.unmount();
    }
  });

  it("keeps loading=true on first-time or signed-out visits when hint or cached user snapshot is absent", async () => {
    // Case A: neither hint nor offline user is present.
    const meGate1 = createDeferred();
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/auth/me")) {
        await meGate1.promise;
        return jsonResponse({ detail: "Not authenticated" }, 401);
      }
      return jsonResponse({}, 200);
    };

    let observed = null;
    function Probe() {
      observed = authMod.useAuth();
      return React.createElement("div", null, observed.loading ? "SPLASH" : observed.user ? "SHELL" : "LOGIN");
    }

    const firstVisit = await mountWithAuth(React.createElement(Probe));
    try {
      assert.equal(observed.loading, true, "First-time visitor must wait on boot splash");
      assert.equal(observed.user, null);
      assert.equal(firstVisit.container.textContent, "SPLASH");

      await act(async () => {
        meGate1.resolve();
        await flush();
      });
      assert.equal(observed.loading, false);
      assert.equal(observed.user, null);
      assert.equal(firstVisit.container.textContent, "LOGIN");
    } finally {
      await firstVisit.unmount();
    }

    // Case B: signed-in hint is set, but offline user snapshot is missing/corrupt.
    authMod.setSignedInHint(true);
    localMem.setItem("morpice_offline_v1:user", "{not valid json");
    const meGate2 = createDeferred();
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/auth/me")) {
        await meGate2.promise;
        return jsonResponse({ detail: "Not authenticated" }, 401);
      }
      return jsonResponse({}, 200);
    };

    const corruptVisit = await mountWithAuth(React.createElement(Probe));
    try {
      assert.equal(observed.loading, true, "Corrupt cached snapshot must fall back to boot splash");
      assert.equal(observed.user, null);
      await act(async () => {
        meGate2.resolve();
        await flush();
      });
      assert.equal(observed.loading, false);
      assert.equal(observed.user, null);
    } finally {
      await corruptVisit.unmount();
    }
  });

  it("handles 401 during background revalidation by clearing offlineStore and signed-in hint, saving return path, and activating SessionExpiredBanner", async () => {
    authMod.setSignedInHint(true);
    offlineStoreMod.saveOfflineUser(sampleUser);

    const meGate = createDeferred();
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/auth/me")) {
        await meGate.promise;
        return jsonResponse({ detail: "Session expired" }, 401);
      }
      return jsonResponse({}, 200);
    };

    let observed = null;
    let activeBanner = null;
    function Probe() {
      observed = authMod.useAuth();
      activeBanner = statusBannerMod.useActiveStatusBanner();
      return React.createElement("div", null, `${observed.user?.username ?? "anon"}:${activeBanner ?? "none"}`);
    }

    const mounted = await mountWithAuth(React.createElement(Probe), ["/requests?filter=pending"]);
    try {
      // Mounted immediately from cached snapshot.
      assert.equal(observed.loading, false);
      assert.equal(observed.user?.username, "alice");
      assert.equal(activeBanner, null);

      // Background /api/auth/me returns 401.
      await act(async () => {
        meGate.resolve();
        await flush();
      });

      assert.equal(observed.sessionExpired, true, "401 must activate sessionExpired state");
      assert.equal(activeBanner, "session-expired", "StatusBannerSlot must show SessionExpiredBanner");
      assert.equal(authMod.hasSignedInHint(), false, "401 must clear SIGNED_IN_HINT_KEY");
      assert.equal(offlineStoreMod.readOfflineUser(), null, "401 must clear offlineStore user snapshot");
      assert.equal(returnPathMod.peekReturnPath(), "/requests?filter=pending", "401 must save active return path");
    } finally {
      await mounted.unmount();
    }

    // Subsequent reload after 401 must NOT hydrate cached shell; it waits on boot splash then shows login.
    const nextMeGate = createDeferred();
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/auth/me")) {
        await nextMeGate.promise;
        return jsonResponse({ detail: "Not authenticated" }, 401);
      }
      return jsonResponse({}, 200);
    };

    const nextMounted = await mountWithAuth(React.createElement(Probe), ["/"]);
    try {
      assert.equal(observed.loading, true);
      assert.equal(observed.user, null);
      await act(async () => {
        nextMeGate.resolve();
        await flush();
      });
      assert.equal(observed.loading, false);
      assert.equal(observed.user, null);
    } finally {
      await nextMounted.unmount();
    }
  });

  it("applies pending offline locale immediately during online hydration and replays PATCH /api/auth/me in background", async () => {
    authMod.setSignedInHint(true);
    offlineStoreMod.saveOfflineUser({ ...sampleUser, locale: "en" });
    offlineStoreMod.savePendingLocale(sampleUser.id, "el");
    await i18nMod.default.changeLanguage("en");

    const meGate = createDeferred();
    const patchGate = createDeferred();
    const patchPayloads = [];

    globalThis.fetch = async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (String(url).endsWith("/auth/me") && method === "GET") {
        await meGate.promise;
        return jsonResponse({ ...sampleUser, locale: "en" }, 200);
      }
      if (String(url).endsWith("/auth/me") && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        patchPayloads.push(body);
        await patchGate.promise;
        return jsonResponse({ ...sampleUser, locale: body.locale }, 200);
      }
      return jsonResponse({}, 200);
    };

    let observed = null;
    function Probe() {
      observed = authMod.useAuth();
      return React.createElement("div", null, `${observed.loading}:${i18nMod.default.language}`);
    }

    const mounted = await mountWithAuth(React.createElement(Probe));
    try {
      // Immediately hydrated in pending locale "el" while GET /api/auth/me is still in flight.
      assert.equal(observed.loading, false);
      assert.equal(i18nMod.default.language, "el", "Pending offline locale must apply immediately during hydration");
      assert.equal(observed.pendingLocaleSync, true);

      // Resolve GET /api/auth/me -> triggers PATCH /api/auth/me in background while staying unblocked.
      await act(async () => {
        meGate.resolve();
        await flush();
      });
      assert.equal(observed.loading, false);
      assert.deepEqual(patchPayloads, [{ locale: "el" }]);

      // Resolve PATCH /api/auth/me -> clears pending locale and updates cached user.
      await act(async () => {
        patchGate.resolve();
        await flush();
      });
      assert.equal(observed.pendingLocaleSync, false);
      assert.equal(offlineStoreMod.readPendingLocale(sampleUser.id), null);
      assert.equal(observed.user?.locale, "el");
      assert.equal(offlineStoreMod.readOfflineUser()?.locale, "el");
      assert.equal(i18nMod.default.language, "el");
    } finally {
      await mounted.unmount();
    }
  });

  it("reconciles role demotion when /api/auth/me resolves so a demoted cached admin redirects cleanly to /", async () => {
    const cachedAdmin = { ...sampleUser, role: "admin" };
    authMod.setSignedInHint(true);
    offlineStoreMod.saveOfflineUser(cachedAdmin);

    const meGate = createDeferred();
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/auth/me")) {
        await meGate.promise;
        return jsonResponse({ ...sampleUser, role: "user" }, 200);
      }
      return jsonResponse({}, 200);
    };

    let currentPath = "";
    function RoleGuardedRoutes() {
      const { user } = authMod.useAuth();
      const loc = useLocation();
      currentPath = loc.pathname;
      if (!user) return React.createElement("div", null, "SIGNED_OUT");
      return React.createElement(
        Routes,
        null,
        React.createElement(Route, { path: "/", element: React.createElement("div", null, "CHAT_HOME") }),
        React.createElement(Route, {
          path: "/status",
          element:
            user.role === "admin"
              ? React.createElement(Navigate, { to: "/admin?tab=streams", replace: true })
              : React.createElement(Navigate, { to: "/", replace: true }),
        }),
        React.createElement(Route, {
          path: "/admin",
          element:
            user.role === "admin"
              ? React.createElement("div", null, "ADMIN_VIEW")
              : React.createElement(Navigate, { to: "/", replace: true }),
        }),
      );
    }

    const mounted = await mountWithAuth(React.createElement(RoleGuardedRoutes), ["/admin"]);
    try {
      // Initially hydrated as cached admin on /admin.
      assert.equal(currentPath, "/admin");
      assert.equal(mounted.container.textContent, "ADMIN_VIEW");

      // Background /api/auth/me resolves with role: "user".
      await act(async () => {
        meGate.resolve();
        await flush();
      });

      assert.equal(currentPath, "/", "Demoted admin must redirect cleanly to /");
      assert.equal(mounted.container.textContent, "CHAT_HOME");
      assert.equal(offlineStoreMod.readOfflineUser()?.role, "user");
    } finally {
      await mounted.unmount();
    }
  });

  it("keeps cached user mounted on NetworkError, RequestTimeoutError, and 5xx during background revalidation", async () => {
    const cases = [
      {
        name: "NetworkError",
        run: async () => {
          globalThis.fetch = async () => {
            throw new TypeError("Failed to fetch");
          };
        },
        expectOffline: true,
      },
      {
        name: "RequestTimeoutError",
        run: async () => {
          globalThis.fetch = (_url, init) =>
            new Promise((_resolve, reject) => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              if (init?.signal?.aborted) {
                reject(err);
                return;
              }
              init?.signal?.addEventListener("abort", () => reject(err), { once: true });
            });
        },
        expectOffline: false,
        triggerTimeout: true,
      },
      {
        name: "HTTP 500",
        run: async () => {
          globalThis.fetch = async () => jsonResponse({ detail: "Internal server error" }, 500);
        },
        expectOffline: false,
      },
    ];

    for (const tc of cases) {
      apiMod.clearApiCache();
      localMem.clear();
      authMod.setSignedInHint(true);
      offlineStoreMod.saveOfflineUser(sampleUser);
      await tc.run();

      const origSetTimeout = globalThis.setTimeout;
      const origClearTimeout = globalThis.clearTimeout;
      const scheduled = [];
      if (tc.triggerTimeout) {
        globalThis.setTimeout = (fn, ms) => {
          const id = scheduled.length + 1;
          scheduled.push({ id, fn, ms });
          return id;
        };
        globalThis.clearTimeout = () => {};
      }

      let observed = null;
      function Probe() {
        observed = authMod.useAuth();
        return React.createElement("div", null, observed.user?.username ?? "none");
      }

      const mounted = await mountWithAuth(React.createElement(Probe));
      try {
        if (tc.triggerTimeout) {
          await act(async () => {
            for (const t of scheduled) t.fn();
            await flush();
          });
        }
        assert.equal(observed.loading, false, `${tc.name}: loading must remain false`);
        assert.equal(observed.user?.username, "alice", `${tc.name}: cached user must remain mounted`);
        assert.equal(observed.sessionExpired, false, `${tc.name}: must not mark sessionExpired`);
        assert.equal(observed.offline, tc.expectOffline, `${tc.name}: offline flag mismatch`);
        assert.equal(authMod.hasSignedInHint(), true, `${tc.name}: must preserve signed-in hint`);
      } finally {
        globalThis.setTimeout = origSetTimeout;
        globalThis.clearTimeout = origClearTimeout;
        await mounted.unmount();
      }
    }
  });
});
