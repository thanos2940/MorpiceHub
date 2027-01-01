import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createMemoryStorage() {
  const store = new Map();
  return {
    get length() {
      return store.size;
    },
    key: (i) => Array.from(store.keys())[i] ?? null,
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

const server = await createServer({
  root: frontendRoot,
  server: { middlewareMode: true, hmr: false, ws: false },
  optimizeDeps: { noDiscovery: true },
  appType: "custom",
  logLevel: "silent",
});

const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
const offlineStoreMod = await server.ssrLoadModule("./src/utils/offlineStore.ts");
const authMod = await server.ssrLoadModule("./src/auth.tsx");
const apiMod = await server.ssrLoadModule("./src/api.ts");
const accountMod = await server.ssrLoadModule("./src/pages/Account.tsx");

test.after(() => server.close());

test("readStoredLocale and persistLocale validate values and handle blocked localStorage safely", () => {
  const { LOCALE_STORAGE_KEY, readStoredLocale, persistLocale } = i18nMod;
  const prevStorage = globalThis.localStorage;

  try {
    // 1. Missing localStorage falls back to "el" and persistLocale does not throw.
    delete globalThis.localStorage;
    assert.equal(readStoredLocale(), "el");
    assert.doesNotThrow(() => persistLocale("en"));

    // 2. Empty and invalid values fall back to "el".
    const mem = createMemoryStorage();
    globalThis.localStorage = mem;
    assert.equal(readStoredLocale(), "el");

    for (const invalid of ["", "fr", "english", "en-US", "el-GR", "123"]) {
      mem.setItem(LOCALE_STORAGE_KEY, invalid);
      assert.equal(readStoredLocale(), "el", `Expected "${invalid}" to fall back to "el"`);
    }

    // 3. Valid values ("en" / "el") are read back accurately.
    mem.setItem(LOCALE_STORAGE_KEY, "en");
    assert.equal(readStoredLocale(), "en");
    mem.setItem(LOCALE_STORAGE_KEY, "el");
    assert.equal(readStoredLocale(), "el");

    // 4. persistLocale normalizes and writes valid locales, ignoring unknown values.
    persistLocale("en-US");
    assert.equal(mem.getItem(LOCALE_STORAGE_KEY), "en");
    persistLocale("el-GR");
    assert.equal(mem.getItem(LOCALE_STORAGE_KEY), "el");
    persistLocale("de");
    assert.equal(mem.getItem(LOCALE_STORAGE_KEY), "el");

    // 5. Blocked storage (private browsing) throws are caught safely.
    globalThis.localStorage = {
      getItem() {
        throw new DOMException("SecurityError");
      },
      setItem() {
        throw new DOMException("QuotaExceededError");
      },
      removeItem() {},
      clear() {},
    };
    assert.equal(readStoredLocale(), "el");
    assert.doesNotThrow(() => persistLocale("en"));
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test("i18n.changeLanguage persists guest locale to localStorage and initializes from readStoredLocale", async () => {
  const { default: i18n, LOCALE_STORAGE_KEY } = i18nMod;
  const prevStorage = globalThis.localStorage;
  const mem = createMemoryStorage();
  globalThis.localStorage = mem;

  try {
    await i18n.changeLanguage("en");
    assert.equal(mem.getItem(LOCALE_STORAGE_KEY), "en");

    await i18n.changeLanguage("el");
    assert.equal(mem.getItem(LOCALE_STORAGE_KEY), "el");

    const i18nSrc = fs.readFileSync(path.join(frontendRoot, "src/i18n.ts"), "utf8");
    assert.match(i18nSrc, /lng:\s*readStoredLocale\(\)/);
    assert.doesNotMatch(i18nSrc, /lng:\s*["']el["']/);
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test("auth.tsx setLocale returns persistence status and Account.tsx gates offline sync note on pendingLocaleSync", () => {
  const { en, el } = i18nMod;
  assert.ok(en.account.languageSyncFailed.length > 0);
  assert.ok(el.account.languageSyncFailed.length > 0);
  assert.ok(en.account.languageOffline.length > 0);
  assert.ok(el.account.languageOffline.length > 0);

  const authSrc = fs.readFileSync(path.join(frontendRoot, "src/auth.tsx"), "utf8");
  assert.match(authSrc, /setLocale:\s*\(locale:\s*string\)\s*=>\s*Promise<boolean>/);
  assert.match(authSrc, /pendingLocaleSync:\s*boolean/);
  assert.match(authSrc, /localeSyncFailed:\s*boolean/);
  assert.match(authSrc, /if\s*\(!user\)\s*return\s*true;/);
  assert.match(authSrc, /const updated = await api\.setLocale\(locale\);/);
  assert.match(authSrc, /catch\s*\(error\)\s*\{[\s\S]*?return\s*false;/);

  const accountSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Account.tsx"), "utf8");
  assert.match(accountSrc, /\{\(pendingLocaleSync \|\| localeSyncFailed\) && \(/);
  assert.match(accountSrc, /pendingLocaleSync \? t\("account\.languageOffline"\) : t\("account\.languageSyncFailed"\)/);
  assert.match(accountSrc, /aria-live="polite"/);
});

test("offlineStore pending locale helpers validate locales, scope by ownerId, clear on account switch/wipe, and degrade safely", () => {
  const {
    OFFLINE_STORE_PREFIX,
    saveOfflineUser,
    savePendingLocale,
    readPendingLocale,
    clearPendingLocale,
    clearOfflineStore,
  } = offlineStoreMod;
  const prevStorage = globalThis.localStorage;
  const alice = {
    id: 11,
    username: "alice",
    email: "alice@example.com",
    avatar_url: null,
    role: "user",
    locale: "en",
    can_request: true,
  };
  const bob = {
    id: 22,
    username: "bob",
    email: null,
    avatar_url: null,
    role: "user",
    locale: "el",
    can_request: true,
  };

  try {
    // Missing localStorage degrades gracefully.
    delete globalThis.localStorage;
    assert.equal(savePendingLocale(alice.id, "el"), false);
    assert.equal(readPendingLocale(alice.id), null);
    assert.doesNotThrow(() => clearPendingLocale());

    // Normal storage: persists valid locales scoped to ownerId.
    const mem = createMemoryStorage();
    globalThis.localStorage = mem;
    saveOfflineUser(alice);

    assert.equal(savePendingLocale(alice.id, "el"), true);
    assert.equal(readPendingLocale(alice.id), "el");
    assert.equal(readPendingLocale(), "el");
    assert.equal(readPendingLocale(bob.id), null);

    // Unsupported locales are rejected on save.
    assert.equal(savePendingLocale(alice.id, "fr"), false);
    assert.equal(savePendingLocale(alice.id, "en-US"), false);
    assert.equal(readPendingLocale(alice.id), "el");

    // Corrupt or tampered storage entries are rejected and cleaned up.
    const pendingKey = `${OFFLINE_STORE_PREFIX}pending_locale`;
    mem.setItem(pendingKey, JSON.stringify({ v: 1, ownerId: alice.id, savedAt: Date.now(), data: "de" }));
    assert.equal(readPendingLocale(alice.id), null);
    assert.equal(mem.getItem(pendingKey), null);

    mem.setItem(pendingKey, "{bad-json");
    assert.equal(readPendingLocale(alice.id), null);
    assert.equal(mem.getItem(pendingKey), null);

    // Switching accounts via saveOfflineUser clears prior user's pending locale.
    assert.equal(savePendingLocale(alice.id, "el"), true);
    saveOfflineUser(bob);
    assert.equal(readPendingLocale(alice.id), null);
    assert.equal(readPendingLocale(bob.id), null);
    assert.equal(mem.getItem(pendingKey), null);

    // clearOfflineStore removes pending locale.
    assert.equal(savePendingLocale(bob.id, "en"), true);
    clearOfflineStore();
    assert.equal(readPendingLocale(bob.id), null);
    assert.equal(mem.getItem(pendingKey), null);

    // Blocked storage (private browsing) does not throw.
    globalThis.localStorage = {
      get length() {
        throw new DOMException("SecurityError");
      },
      key() {
        throw new DOMException("SecurityError");
      },
      getItem() {
        throw new DOMException("SecurityError");
      },
      setItem() {
        throw new DOMException("QuotaExceededError");
      },
      removeItem() {
        throw new DOMException("SecurityError");
      },
      clear() {},
    };
    assert.equal(savePendingLocale(alice.id, "el"), false);
    assert.equal(readPendingLocale(alice.id), null);
    assert.doesNotThrow(() => clearPendingLocale());
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test("AuthProvider and AccountPage gate offline notice, preserve offline cold boot, replay on reconnect, handle failures, and clear on sign-out/401", async () => {
  const React = (await import("react")).default;
  const { createRoot } = await import("react-dom/client");
  const { I18nextProvider } = await import("react-i18next");
  const { MemoryRouter } = await import("react-router-dom");
  const { act } = React;
  const i18n = i18nMod.default;
  const AccountPage = accountMod.default;

  // Minimal DOM stub for React 18 createRoot + AccountPage.
  class StubNode {
    constructor(nodeType, tagName = "") {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.nodeName = tagName;
      this.childNodes = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.style = {};
      this.listeners = new Map();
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
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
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
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event) {
      for (const fn of this.listeners.get(event.type) ?? []) fn(event);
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
  const createStubDocument = () => {
    const doc = {
      nodeType: 9,
      documentElement: new StubHTMLElement("html"),
      body: new StubHTMLElement("body"),
      head: new StubHTMLElement("head"),
      activeElement: null,
      visibilityState: "visible",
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
        const node = new StubNode(3, "#text");
        node._text = String(text ?? "");
        node.ownerDocument = doc;
        return node;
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
  };

  const jsonResponse = (body, status = 200) => ({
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
  });

  const flush = async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
  };

  /** Lets a chain of mocked calls and their state updates finish. */
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  const prevStorage = globalThis.localStorage;
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;

  const stubDoc = createStubDocument();
  const windowListeners = new Map();
  let navigatorOnline = true;

  const setNavigatorOnline = (online) => {
    navigatorOnline = online;
  };

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.document = stubDoc;
  globalThis.HTMLElement = StubHTMLElement;
  globalThis.HTMLIFrameElement = class StubIFrame extends StubHTMLElement {};
  const navStub = {
    get onLine() {
      return navigatorOnline;
    },
    userAgent: "Mozilla/5.0",
    maxTouchPoints: 0,
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: navStub });
  globalThis.window = {
    HTMLElement: StubHTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    navigator: navStub,
    // The reconnect check is covered on its own; here "online" events drive recovery.
    setTimeout: () => 0,
    clearTimeout() {},
    location: { pathname: "/hub/account", search: "", hash: "", origin: "http://localhost" },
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

  const mem = createMemoryStorage();
  globalThis.localStorage = mem;
  apiMod.clearApiCache();

  const alice = {
    id: 1,
    username: "alice",
    email: "alice@example.com",
    avatar_url: null,
    role: "user",
    locale: "en",
    can_request: true,
  };

  try {
    // --- Scenario 1 & 2 & 3: Offline Profile shows no banner until language changes,
    // switching back clears it, switching offline + reconnecting replays PATCH /auth/me ---
    await i18n.changeLanguage("en");
    let serverUser = { ...alice };
    let isNetworkDown = true;
    const patchPayloads = [];
    let patchStatus = 200;

    authMod.setSignedInHint(true);
    offlineStoreMod.saveOfflineUser(alice);
    setNavigatorOnline(false);

    globalThis.fetch = async (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (isNetworkDown) {
        throw new TypeError("Failed to fetch");
      }
      if (url.endsWith("/auth/me") && method === "GET") {
        return jsonResponse(serverUser, 200);
      }
      if (url.endsWith("/auth/me") && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        patchPayloads.push(body);
        if (patchStatus !== 200) {
          return jsonResponse({ detail: "Server error" }, patchStatus);
        }
        serverUser = { ...serverUser, locale: body.locale };
        return jsonResponse(serverUser, 200);
      }
      if (url.endsWith("/auth/logout") && method === "POST") {
        return jsonResponse({ status: "ok" }, 200);
      }
      return jsonResponse({}, 200);
    };

    let observedAuth = null;
    function Harness() {
      observedAuth = authMod.useAuth();
      return React.createElement(AccountPage);
    }

    const container = stubDoc.createElement("div");
    stubDoc.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(
          I18nextProvider,
          { i18n },
          React.createElement(
            MemoryRouter,
            { initialEntries: ["/account"] },
            React.createElement(authMod.AuthProvider, null, React.createElement(Harness)),
          ),
        ),
      );
      await flush();
    });

    // Offline with no pending change: languageOffline banner must be hidden.
    assert.equal(observedAuth.offline, true);
    assert.equal(observedAuth.pendingLocaleSync, false);
    assert.equal(observedAuth.localeSyncFailed, false);
    assert.equal(container.textContent.includes(i18nMod.en.account.languageOffline), false);
    assert.equal(container.textContent.includes(i18nMod.en.account.languageSyncFailed), false);

    // Switch language offline from en -> el: stores pending locale & shows languageOffline.
    await act(async () => {
      const saved = await observedAuth.setLocale("el");
      assert.equal(saved, false);
      await flush();
    });
    assert.equal(i18n.language, "el");
    assert.equal(offlineStoreMod.readPendingLocale(alice.id), "el");
    assert.equal(observedAuth.pendingLocaleSync, true);
    assert.equal(observedAuth.localeSyncFailed, false);
    assert.equal(container.textContent.includes(i18nMod.el.account.languageOffline), true);

    // Switch back to saved server language (en) while still offline: clears pending & hides banner.
    await act(async () => {
      const saved = await observedAuth.setLocale("en");
      assert.equal(saved, true);
      await flush();
    });
    assert.equal(i18n.language, "en");
    assert.equal(offlineStoreMod.readPendingLocale(alice.id), null);
    assert.equal(observedAuth.pendingLocaleSync, false);
    assert.equal(container.textContent.includes(i18nMod.en.account.languageOffline), false);

    // Switch to el offline again, unmount, and simulate offline cold boot reload.
    await act(async () => {
      await observedAuth.setLocale("el");
      await flush();
    });
    assert.equal(offlineStoreMod.readPendingLocale(alice.id), "el");

    await act(async () => {
      root.unmount();
    });

    // Simulate reload while offline where cachedUser.locale is still "en" and i18n starts on "en".
    await i18n.changeLanguage("en");
    const reloadContainer = stubDoc.createElement("div");
    stubDoc.body.appendChild(reloadContainer);
    const reloadRoot = createRoot(reloadContainer);

    await act(async () => {
      reloadRoot.render(
        React.createElement(
          I18nextProvider,
          { i18n },
          React.createElement(
            MemoryRouter,
            { initialEntries: ["/account"] },
            React.createElement(authMod.AuthProvider, null, React.createElement(Harness)),
          ),
        ),
      );
      await flush();
    });

    // Offline cold boot must preserve pending locale "el" instead of reverting to cachedUser.locale ("en").
    assert.equal(i18n.language, "el");
    assert.equal(observedAuth.pendingLocaleSync, true);
    assert.equal(reloadContainer.textContent.includes(i18nMod.el.account.languageOffline), true);

    // Restore connectivity -> refresh() replays PATCH /auth/me with "el", clears pending, updates cached user.
    isNetworkDown = false;
    setNavigatorOnline(true);
    await act(async () => {
      await observedAuth.refresh();
      await flush();
    });

    assert.deepEqual(patchPayloads, [{ locale: "el" }]);
    assert.equal(i18n.language, "el");
    assert.equal(observedAuth.user?.locale, "el");
    assert.equal(offlineStoreMod.readOfflineUser()?.locale, "el");
    assert.equal(offlineStoreMod.readPendingLocale(alice.id), null);
    assert.equal(observedAuth.pendingLocaleSync, false);
    assert.equal(observedAuth.localeSyncFailed, false);
    assert.equal(reloadContainer.textContent.includes(i18nMod.el.account.languageOffline), false);

    // --- Scenario 3b: any answered API call replays the queued language, without
    // a browser "online" event, and the replay's own calls don't start another ---
    isNetworkDown = true;
    await act(async () => {
      globalThis.window.dispatchEvent({ type: "offline" });
      await observedAuth.setLocale("en");
      await flush();
    });
    assert.equal(observedAuth.pendingLocaleSync, true);
    isNetworkDown = false;
    patchPayloads.length = 0;
    let reconnects = 0;
    const stopCounting = apiMod.subscribeApiTransport((event) => {
      if (event.type === "reconnect") reconnects += 1;
    });
    await act(async () => {
      await apiMod.api.config();
      await settle();
    });
    stopCounting();
    assert.deepEqual(patchPayloads, [{ locale: "en" }]);
    assert.equal(reconnects, 1, "recovery must be announced once");
    assert.equal(observedAuth.offline, false);
    assert.equal(observedAuth.pendingLocaleSync, false);
    assert.equal(observedAuth.user?.locale, "en");
    assert.equal(offlineStoreMod.readPendingLocale(alice.id), null);

    // --- Scenario 3c: a language picked while the replay is in flight wins,
    // whether the replay then succeeds or fails ---
    for (const replayStatus of [200, 500]) {
      serverUser = { ...serverUser, locale: "en" };
      isNetworkDown = true;
      await act(async () => {
        globalThis.window.dispatchEvent({ type: "offline" });
        await observedAuth.setLocale("el");
        await flush();
      });
      isNetworkDown = false;
      const answer = globalThis.fetch;
      let releaseReplay;
      const replayGate = new Promise((resolve) => {
        releaseReplay = resolve;
      });
      let gated = false;
      globalThis.fetch = async (url, init) => {
        if (!gated && (init?.method ?? "GET").toUpperCase() === "PATCH") {
          gated = true;
          await replayGate;
          return replayStatus === 200
            ? jsonResponse({ ...serverUser, locale: "el" }, 200)
            : jsonResponse({ detail: "Server error" }, replayStatus);
        }
        return answer(url, init);
      };
      patchPayloads.length = 0;
      await act(async () => {
        const refreshing = observedAuth.refresh();
        await settle();
        assert.equal(gated, true, "the queued language must be replaying");
        // "en" is what the cached user still says, but "el" is already on its way.
        assert.equal(await observedAuth.setLocale("en"), true);
        releaseReplay();
        await refreshing;
        await settle();
      });
      globalThis.fetch = answer;
      assert.deepEqual(patchPayloads, [{ locale: "en" }], "the newer pick must reach the server");
      assert.equal(i18n.language, "en");
      assert.equal(observedAuth.user?.locale, "en");
      assert.equal(offlineStoreMod.readOfflineUser()?.locale, "en");
      assert.equal(offlineStoreMod.readPendingLocale(alice.id), null);
      assert.equal(observedAuth.pendingLocaleSync, false);
      assert.equal(observedAuth.localeSyncFailed, false);
    }

    // --- Scenario 3d: a language saved while /auth/me is in flight isn't undone by it ---
    {
      const answer = globalThis.fetch;
      let releaseMe;
      const meGate = new Promise((resolve) => {
        releaseMe = resolve;
      });
      globalThis.fetch = async (url, init) => {
        if (url.endsWith("/auth/me") && (init?.method ?? "GET").toUpperCase() === "GET") {
          const stale = { ...serverUser };
          await meGate;
          return jsonResponse(stale, 200);
        }
        return answer(url, init);
      };
      await act(async () => {
        const refreshing = observedAuth.refresh();
        await settle();
        assert.equal(await observedAuth.setLocale("el"), true);
        releaseMe();
        await refreshing;
        await settle();
      });
      globalThis.fetch = answer;
      assert.equal(i18n.language, "el");
      assert.equal(observedAuth.user?.locale, "el");
      assert.equal(offlineStoreMod.readOfflineUser()?.locale, "el");
    }

    // --- Scenario 4: Reconnect PATCH failure (HTTP 500) keeps chosen language locally & shows languageSyncFailed ---
    isNetworkDown = true;
    setNavigatorOnline(false);
    await act(async () => {
      globalThis.window.dispatchEvent({ type: "offline" });
      await observedAuth.setLocale("en");
      await flush();
    });
    assert.equal(i18n.language, "en");
    assert.equal(offlineStoreMod.readPendingLocale(alice.id), "en");

    isNetworkDown = false;
    setNavigatorOnline(true);
    patchStatus = 500;
    await act(async () => {
      await observedAuth.refresh();
      await flush();
    });
    assert.equal(i18n.language, "en");
    assert.equal(observedAuth.pendingLocaleSync, false);
    assert.equal(observedAuth.localeSyncFailed, true);
    assert.equal(reloadContainer.textContent.includes(i18nMod.en.account.languageSyncFailed), true);

    // --- Scenario 5: Online non-network failure shows languageSyncFailed ---
    patchStatus = 500;
    await act(async () => {
      const saved = await observedAuth.setLocale("en");
      assert.equal(saved, false);
      await flush();
    });
    assert.equal(observedAuth.localeSyncFailed, true);
    assert.equal(reloadContainer.textContent.includes(i18nMod.en.account.languageSyncFailed), true);

    // --- Scenario 6: Sign-out clears pending locale from localStorage ---
    isNetworkDown = true;
    setNavigatorOnline(false);
    await act(async () => {
      globalThis.window.dispatchEvent({ type: "offline" });
      await observedAuth.setLocale("en");
      await flush();
    });
    assert.equal(offlineStoreMod.readPendingLocale(alice.id), "en");

    await act(async () => {
      await observedAuth.signOut();
      await flush();
    });
    assert.equal(offlineStoreMod.readPendingLocale(alice.id), null);
    assert.equal(observedAuth.pendingLocaleSync, false);

    // --- Scenario 7: HTTP 401 on refresh clears pending locale from localStorage ---
    authMod.setSignedInHint(true);
    offlineStoreMod.saveOfflineUser(alice);
    offlineStoreMod.savePendingLocale(alice.id, "el");
    assert.equal(offlineStoreMod.readPendingLocale(alice.id), "el");

    isNetworkDown = false;
    setNavigatorOnline(true);
    globalThis.fetch = async () => jsonResponse({ detail: "Unauthorized" }, 401);
    await act(async () => {
      await observedAuth.refresh();
      await flush();
    });
    assert.equal(offlineStoreMod.readPendingLocale(alice.id), null);
    assert.equal(observedAuth.pendingLocaleSync, false);

    await act(async () => {
      reloadRoot.unmount();
    });
  } finally {
    globalThis.fetch = prevFetch;
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
    if (prevHTMLElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHTMLElement;
    if (prevHTMLIFrameElement === undefined) delete globalThis.HTMLIFrameElement;
    else globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

test("Notifications.tsx uses distinct push error copy and wires inline install button for needs-install", () => {
  const { en, el } = i18nMod;

  // Distinct English copy for enable, disable, and test failures
  assert.notEqual(en.push.failed, en.push.disableFailed);
  assert.notEqual(en.push.failed, en.push.testFailed);
  assert.notEqual(en.push.disableFailed, en.push.testFailed);

  // Distinct Greek copy for enable, disable, and test failures
  assert.notEqual(el.push.failed, el.push.disableFailed);
  assert.notEqual(el.push.failed, el.push.testFailed);
  assert.notEqual(el.push.disableFailed, el.push.testFailed);

  const notifSrc = fs.readFileSync(
    path.join(frontendRoot, "src/components/Notifications.tsx"),
    "utf8",
  );
  assert.match(notifSrc, /onRequestInstall\?:\s*\(\)\s*=>\s*void/);
  assert.match(notifSrc, /t\(next\s*\?\s*"push\.failed"\s*:\s*"push\.disableFailed"\)/);
  assert.match(notifSrc, /res\.delivered\s*>\s*0\s*\?\s*t\("push\.testSent"\)\s*:\s*t\("push\.testFailed"\)/);
  assert.match(notifSrc, /catch\s*\{\s*setNote\(t\("push\.testFailed"\)\);/);
  assert.match(notifSrc, /state\s*===\s*"needs-install"\s*&&\s*onRequestInstall/);
  assert.match(notifSrc, /onClick=\{onRequestInstall\}/);

  const accountSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Account.tsx"), "utf8");
  assert.match(
    accountSrc,
    /<NotificationSettings\s+onRequestInstall=\{\(\)\s*=>\s*setShowInstall\(true\)\}\s*\/>/,
  );
});

test("PWAInstallModal uses browser-neutral fallback steps without Chrome-specific menu assumptions", async () => {
  const { default: i18n, en, el } = i18nMod;

  // Chrome-only keys must be removed from both locales.
  for (const catalog of [en.pwa, el.pwa]) {
    for (const key of Object.keys(catalog)) {
      assert.ok(!key.startsWith("chromeStep"), `Unexpected Chrome-specific key pwa.${key}`);
    }
  }

  const modalSrc = fs.readFileSync(
    path.join(frontendRoot, "src/components/PWAInstallModal.tsx"),
    "utf8",
  );
  assert.doesNotMatch(modalSrc, /chromeStep/);
  assert.doesNotMatch(modalSrc, /⋮/);
  assert.match(modalSrc, /t\("pwa\.browserStep1"\)/);
  assert.match(modalSrc, /t\("pwa\.browserStep2Before"\)/);
  assert.match(modalSrc, /t\("pwa\.browserStep2Action"\)/);
  assert.match(modalSrc, /t\("pwa\.browserStep2Or"\)/);
  assert.match(modalSrc, /t\("pwa\.browserStep2AltAction"\)/);

  // Verify English and Greek fallback copy is browser-neutral.
  await i18n.changeLanguage("en");
  const enCopy = [
    i18n.t("pwa.browserStep1"),
    i18n.t("pwa.browserStep2Before"),
    i18n.t("pwa.browserStep2Action"),
    i18n.t("pwa.browserStep2Or"),
    i18n.t("pwa.browserStep2AltAction"),
  ].join(" ");
  assert.match(enCopy, /browser's menu/i);
  assert.match(enCopy, /Install app/);
  assert.match(enCopy, /Add to Home Screen/);
  assert.doesNotMatch(enCopy, /Chrome/);
  assert.doesNotMatch(enCopy, /⋮/);

  await i18n.changeLanguage("el");
  const elCopy = [
    i18n.t("pwa.browserStep1"),
    i18n.t("pwa.browserStep2Before"),
    i18n.t("pwa.browserStep2Action"),
    i18n.t("pwa.browserStep2Or"),
    i18n.t("pwa.browserStep2AltAction"),
  ].join(" ");
  assert.match(elCopy, /μενού του browser/);
  assert.match(elCopy, /Εγκατάσταση εφαρμογής/);
  assert.match(elCopy, /Προσθήκη στην αρχική οθόνη/);
  assert.doesNotMatch(elCopy, /Chrome/);
  assert.doesNotMatch(elCopy, /⋮/);
});

test("getDeniedCopyKey selects standalone iOS vs browser copy and both locales define denial/retry keys", async () => {
  const { en, el } = i18nMod;
  const notifMod = await server.ssrLoadModule("./src/components/Notifications.tsx");
  const { getDeniedCopyKey } = notifMod;

  // Verify EN and EL dictionaries include all new keys with distinct standalone iOS / browser denied guidance.
  for (const catalog of [en.push, el.push]) {
    assert.ok(catalog.denied.length > 0);
    assert.ok(catalog.deniedDesktop.length > 0);
    assert.notEqual(catalog.denied, catalog.deniedDesktop);
    assert.ok(catalog.deniedTitle.length > 0);
    assert.ok(catalog.retry.length > 0);
    assert.ok(catalog.dismiss.length > 0);
  }
  assert.match(en.push.denied, /phone's Settings/i);
  assert.match(en.push.deniedDesktop, /browser's site settings/i);
  assert.match(el.push.deniedDesktop, /browser/i);

  const prevWindow = globalThis.window;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  const setEnv = ({
    userAgent,
    coarsePointer = false,
    maxTouchPoints = coarsePointer ? 5 : 0,
    displayModeStandalone = false,
    navigatorStandalone = false,
    omitNavigator = false,
    omitMatchMedia = false,
  }) => {
    const nav = {
      userAgent,
      maxTouchPoints,
      ...(navigatorStandalone ? { standalone: true } : {}),
    };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: nav,
    });
    const win = {};
    if (!omitMatchMedia) {
      win.matchMedia = (query) => ({
        matches:
          query === "(pointer: coarse)"
            ? coarsePointer
            : query === "(display-mode: standalone)"
              ? displayModeStandalone
              : false,
      });
    }
    if (!omitNavigator) {
      win.navigator = nav;
    }
    globalThis.window = win;
  };

  try {
    // Standalone iPhone via display-mode media query
    setEnv({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      coarsePointer: true,
      displayModeStandalone: true,
    });
    assert.equal(getDeniedCopyKey(), "push.denied");

    // Standalone iPhone via legacy navigator.standalone
    setEnv({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      coarsePointer: true,
      navigatorStandalone: true,
    });
    assert.equal(getDeniedCopyKey(), "push.denied");

    // Standalone iPadOS (reports Macintosh UA with touch points > 1)
    setEnv({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
      maxTouchPoints: 5,
      displayModeStandalone: true,
    });
    assert.equal(getDeniedCopyKey(), "push.denied");

    // Non-standalone iOS tabs fall back to browser copy
    setEnv({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      coarsePointer: true,
      displayModeStandalone: false,
      navigatorStandalone: false,
    });
    assert.equal(getDeniedCopyKey(), "push.deniedDesktop");

    setEnv({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
      maxTouchPoints: 5,
      displayModeStandalone: false,
      navigatorStandalone: false,
    });
    assert.equal(getDeniedCopyKey(), "push.deniedDesktop");

    // Android mobile browser and Android standalone PWA use browser site settings copy
    setEnv({
      userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)",
      coarsePointer: true,
      displayModeStandalone: false,
    });
    assert.equal(getDeniedCopyKey(), "push.deniedDesktop");

    setEnv({
      userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)",
      coarsePointer: true,
      displayModeStandalone: true,
    });
    assert.equal(getDeniedCopyKey(), "push.deniedDesktop");

    // Touch laptop with coarse pointer uses browser site settings copy
    setEnv({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0",
      coarsePointer: true,
      maxTouchPoints: 10,
    });
    assert.equal(getDeniedCopyKey(), "push.deniedDesktop");

    // Desktop browser uses browser site settings copy
    setEnv({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125.0",
      coarsePointer: false,
    });
    assert.equal(getDeniedCopyKey(), "push.deniedDesktop");

    // Partial window mocks (missing navigator or matchMedia) do not throw
    setEnv({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      omitNavigator: true,
      omitMatchMedia: true,
    });
    assert.equal(getDeniedCopyKey(), "push.deniedDesktop");

    setEnv({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
      omitMatchMedia: true,
      navigatorStandalone: true,
    });
    assert.equal(getDeniedCopyKey(), "push.denied");
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
  }
});

test("NotifyPrompt keeps mounted on error and denial with aria-live feedback, retry, and visibilitychange recovery", () => {
  const notifSrc = fs.readFileSync(
    path.join(frontendRoot, "src/components/Notifications.tsx"),
    "utf8",
  );

  // NotificationSettings shares device-aware denied copy.
  assert.match(notifSrc, /state\s*===\s*"denied"\s*\?\s*t\(getDeniedCopyKey\(\)\)/);

  // NotifyPrompt tracks inline error, retry label, and post-interaction denial via root LiveAnnouncer without nagging on initial mount.
  assert.match(notifSrc, /useLiveAnnouncer/);
  assert.match(notifSrc, /const showDenied = state === "denied" && deniedFromPrompt;/);
  assert.match(notifSrc, /announce\(t\(getDeniedCopyKey\(\)\),\s*"polite"\)/);
  assert.match(notifSrc, /announce\(t\("push\.failed"\),\s*"assertive"\)/);
  assert.match(notifSrc, /t\("push\.failed"\)/);
  assert.match(notifSrc, /failedAttempt \? t\("push\.retry"\) : t\("push\.enable"\)/);
  assert.match(notifSrc, /t\("push\.deniedTitle"\)/);
  assert.match(notifSrc, /t\("push\.dismiss"\)/);

  // visibilitychange listener refreshes push state while showing denied recovery.
  assert.match(
    notifSrc,
    /if\s*\(!show \|\| dismissed \|\| !deniedFromPrompt \|\| state !== "denied"\)\s*return;[\s\S]*?document\.addEventListener\("visibilitychange", onVisible\)/,
  );
  assert.match(notifSrc, /getPushState\(\{\s*heal:\s*true\s*\}\)/);
});

test("Account.tsx lazy-loads PWAInstallModal inside Suspense only after first open", () => {
  const accountSrc = fs.readFileSync(path.join(frontendRoot, "src/pages/Account.tsx"), "utf8");

  assert.doesNotMatch(
    accountSrc,
    /^\s*import\s+(?!type\b)[^;]*from\s+["']\.\.\/components\/PWAInstallModal["']/m,
    "Account.tsx must not statically import PWAInstallModal",
  );
  assert.match(
    accountSrc,
    /lazy\(\s*\(\)\s*=>[\s\S]*?import\(\s*["']\.\.\/components\/PWAInstallModal["']\s*\)/,
    "Account.tsx must lazy-load PWAInstallModal",
  );
  assert.match(
    accountSrc,
    /\{\(hasOpenedInstall \|\| showInstall\)\s*&&\s*\(\s*<LazySheetSlot\s+chunk=\{PWAInstallModal\}\s+open=\{showInstall\}[\s\S]*?>\s*<PWAInstallModal\s+isOpen=\{showInstall\}\s+onClose=\{\(\)\s*=>\s*setShowInstall\(false\)\}\s*\/>\s*<\/LazySheetSlot>\s*\)\}/,
    "Account.tsx must gate PWAInstallModal behind hasOpenedInstall inside LazySheetSlot",
  );
});

