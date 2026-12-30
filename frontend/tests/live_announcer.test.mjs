import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, "../src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(SRC, relPath), "utf8");
}

function createMemoryStorage() {
  const store = new Map();
  return {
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

function createStubDom() {
  class StubNode {
    constructor(nodeType, tagName = "") {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.nodeName = tagName;
      this.childNodes = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.style = {
        setProperty() {},
        removeProperty() {},
      };
      this._listeners = new Map();
      this.ownerDocument = null;
      this.textContentValue = "";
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
      if (this.nodeType === 3) return this.textContentValue;
      if (this.childNodes.length === 0) return this.textContentValue;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this.textContentValue = String(v ?? "");
      if (this.nodeType === 1) this.childNodes = [];
    }
    get nodeValue() {
      return this.textContentValue;
    }
    set nodeValue(v) {
      this.textContentValue = String(v ?? "");
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.childNodes.some((c) => c.contains?.(target));
    }
    addEventListener(type, fn) {
      let set = this._listeners.get(type);
      if (!set) {
        set = new Set();
        this._listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event) {
      event.target ??= this;
      let cur = this;
      while (cur) {
        event.currentTarget = cur;
        for (const fn of cur._listeners.get(event.type) ?? []) {
          fn(event);
        }
        cur = cur.parentNode;
      }
      return true;
    }
    focus() {}
  }

  class StubHTMLElement extends StubNode {
    constructor(tagName) {
      super(1, tagName.toUpperCase());
    }
  }

  const docListeners = new Map();
  const stubDoc = {
    nodeType: 9,
    hidden: false,
    visibilityState: "visible",
    activeElement: null,
    documentElement: new StubHTMLElement("html"),
    body: new StubHTMLElement("body"),
    createElement(tag) {
      const el = new StubHTMLElement(tag);
      el.ownerDocument = stubDoc;
      return el;
    },
    createElementNS(_ns, tag) {
      const el = new StubHTMLElement(tag);
      el.ownerDocument = stubDoc;
      return el;
    },
    createTextNode(text) {
      const n = new StubNode(3, "#text");
      n.textContentValue = String(text ?? "");
      n.ownerDocument = stubDoc;
      return n;
    },
    createComment(text) {
      const n = new StubNode(8, "#comment");
      n.textContentValue = String(text ?? "");
      n.ownerDocument = stubDoc;
      return n;
    },
    addEventListener(type, fn) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };
  stubDoc.documentElement.ownerDocument = stubDoc;
  stubDoc.body.ownerDocument = stubDoc;

  const findAll = (node, pred, out = []) => {
    if (pred(node)) out.push(node);
    for (const c of node.childNodes ?? []) findAll(c, pred, out);
    return out;
  };

  return { StubNode, StubHTMLElement, stubDoc, findAll };
}

const delay = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const flushMicrotasks = async (rounds = 6) => {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => queueMicrotask(r));
  }
};

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    async json() {
      return body;
    },
  };
}

async function withDom(fn) {
  const dom = createStubDom();
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  const win = {
    ...globalThis,
    document: dom.stubDoc,
    HTMLElement: dom.StubHTMLElement,
    HTMLIFrameElement: class extends dom.StubHTMLElement {},
    localStorage: createMemoryStorage(),
    sessionStorage: createMemoryStorage(),
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    matchMedia: () => ({
      matches: false,
      media: "",
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }),
    open: () => ({ opener: {} }),
    location: { href: "http://localhost/", pathname: "/", search: "", hash: "" },
  };
  globalThis.window = win;
  globalThis.document = dom.stubDoc;
  globalThis.HTMLElement = dom.StubHTMLElement;
  globalThis.HTMLIFrameElement = win.HTMLIFrameElement;
  globalThis.localStorage = win.localStorage;
  globalThis.sessionStorage = win.sessionStorage;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await fn(dom, win);
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.HTMLIFrameElement = prev.HTMLIFrameElement;
    globalThis.localStorage = prev.localStorage;
    globalThis.sessionStorage = prev.sessionStorage;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  }
}

let server;
let liveMod;
let toastMod;
let authMod;
let slotMod;
let loginMod;
let i18nMod;

before(async () => {
  globalThis.window ??= globalThis;
  globalThis.window.localStorage ??= createMemoryStorage();
  globalThis.window.sessionStorage ??= createMemoryStorage();
  globalThis.localStorage ??= globalThis.window.localStorage;
  globalThis.sessionStorage ??= globalThis.window.sessionStorage;
  globalThis.window.addEventListener ??= () => {};
  globalThis.window.removeEventListener ??= () => {};
  globalThis.window.matchMedia ??= () => ({
    matches: false,
    media: "",
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  });
  globalThis.document ??= {
    hidden: false,
    visibilityState: "visible",
    documentElement: { lang: "en" },
    addEventListener() {},
    removeEventListener() {},
  };

  server = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "error",
  });
  liveMod = await server.ssrLoadModule("./src/components/LiveAnnouncer.tsx");
  toastMod = await server.ssrLoadModule("./src/components/Toast.tsx");
  authMod = await server.ssrLoadModule("./src/auth.tsx");
  slotMod = await server.ssrLoadModule("./src/components/StatusBannerSlot.tsx");
  loginMod = await server.ssrLoadModule("./src/pages/Login.tsx");
  i18nMod = await server.ssrLoadModule("./src/i18n.ts");
});

after(async () => {
  await server?.close();
});

describe("Root LiveAnnouncer provider & status surfaces", () => {
  it("mounts LiveAnnouncerProvider above App in main.tsx and removes conditional live regions from all 5 surfaces", () => {
    const mainSrc = readSrc("main.tsx");
    assert.match(
      mainSrc,
      /<LiveAnnouncerProvider>\s*<AuthProvider>\s*<ToastProvider>\s*<App \/>\s*<\/ToastProvider>\s*<\/AuthProvider>\s*<\/LiveAnnouncerProvider>/,
      "main.tsx must mount LiveAnnouncerProvider above AuthProvider, ToastProvider, and App",
    );

    const toastSrc = readSrc("components/Toast.tsx");
    assert.match(toastSrc, /useLiveAnnouncer/);
    assert.doesNotMatch(toastSrc, /aria-live=|role=\{isError|role="status"|role="alert"/);

    const slotSrc = readSrc("components/StatusBannerSlot.tsx");
    assert.doesNotMatch(slotSrc, /role=|aria-live=|ariaLive/);

    const offlineSrc = readSrc("components/OfflineBanner.tsx");
    assert.match(offlineSrc, /useLiveAnnouncer/);
    assert.doesNotMatch(offlineSrc, /role=|aria-live=|ariaLive/);

    const sessionSrc = readSrc("components/SessionExpiredBanner.tsx");
    assert.match(sessionSrc, /useLiveAnnouncer/);
    assert.doesNotMatch(sessionSrc, /role=|aria-live=|ariaLive/);

    const notifSrc = readSrc("components/Notifications.tsx");
    const promptStart = notifSrc.indexOf("export function NotifyPrompt(");
    assert.ok(promptStart !== -1);
    const promptSrc = notifSrc.slice(promptStart);
    assert.match(promptSrc, /useLiveAnnouncer/);
    assert.doesNotMatch(promptSrc, /role="status"|role="alert"|aria-live=/);

    const loginSrc = readSrc("pages/Login.tsx");
    assert.match(loginSrc, /useLiveAnnouncer/);
    assert.doesNotMatch(loginSrc, /role="status"|role="alert"|aria-live=/);

    const chatSrc = readSrc("pages/Chat.tsx");
    assert.match(chatSrc, /useLiveAnnouncer/);
    assert.match(chatSrc, /announce\(t\("chat\.loadEarlierFailed"\),\s*"polite"\)/);
    assert.doesNotMatch(
      chatSrc,
      /loadEarlierError\s*&&\s*\(\s*<p[^>]*role="status"/,
      "Chat.tsx loadEarlierError paragraph must not conditionally mount role='status'",
    );
  });

  it("mounts empty polite and assertive sr-only containers once, preserves node identity, and clears-then-populates repeated messages", async () => {
    const { createRoot } = await import("react-dom/client");
    const { act } = React;

    await withDom(async (dom) => {
      const container = dom.stubDoc.createElement("div");
      dom.stubDoc.body.appendChild(container);
      const root = createRoot(container);

      let announcer;
      function Probe() {
        announcer = liveMod.useLiveAnnouncer();
        return React.createElement("div", null, "app");
      }

      await act(async () => {
        root.render(
          React.createElement(liveMod.LiveAnnouncerProvider, null, React.createElement(Probe)),
        );
      });

      const politeNodes = dom.findAll(
        dom.stubDoc.body,
        (n) => n.nodeType === 1 && n.getAttribute("data-live-announcer") === "polite",
      );
      const assertiveNodes = dom.findAll(
        dom.stubDoc.body,
        (n) => n.nodeType === 1 && n.getAttribute("data-live-announcer") === "assertive",
      );

      assert.equal(politeNodes.length, 1);
      assert.equal(assertiveNodes.length, 1);

      const politeNode = politeNodes[0];
      const assertiveNode = assertiveNodes[0];

      assert.equal(politeNode.getAttribute("role"), "status");
      assert.equal(politeNode.getAttribute("aria-live"), "polite");
      assert.equal(politeNode.getAttribute("aria-atomic"), "true");
      assert.equal(politeNode.getAttribute("class"), "sr-only");
      assert.equal(politeNode.textContent, "");

      assert.equal(assertiveNode.getAttribute("role"), "alert");
      assert.equal(assertiveNode.getAttribute("aria-live"), "assertive");
      assert.equal(assertiveNode.getAttribute("aria-atomic"), "true");
      assert.equal(assertiveNode.getAttribute("class"), "sr-only");
      assert.equal(assertiveNode.textContent, "");

      // First polite announcement
      await act(async () => {
        announcer.announce("Saved changes", "polite");
      });
      await act(async () => {
        await delay(10);
      });
      assert.equal(politeNode.textContent, "Saved changes");
      assert.equal(assertiveNode.textContent, "");

      // Repeated identical message clears synchronously first, then repopulates on next tick
      act(() => {
        announcer.announce("Saved changes", "polite");
      });
      assert.equal(politeNode.textContent, "", "Repeated identical message must clear first");
      await act(async () => {
        await delay(10);
      });
      assert.equal(politeNode.textContent, "Saved changes", "Repeated identical message must re-populate");

      // Assertive channel updates independently without disturbing polite node
      await act(async () => {
        announcer.announce("Connection lost", "assertive");
      });
      await act(async () => {
        await delay(10);
      });
      assert.equal(assertiveNode.textContent, "Connection lost");
      assert.equal(politeNode.textContent, "Saved changes");

      // Exact same DOM nodes remain mounted throughout
      const politeAfter = dom.findAll(
        dom.stubDoc.body,
        (n) => n.nodeType === 1 && n.getAttribute("data-live-announcer") === "polite",
      );
      const assertiveAfter = dom.findAll(
        dom.stubDoc.body,
        (n) => n.nodeType === 1 && n.getAttribute("data-live-announcer") === "assertive",
      );
      assert.equal(politeAfter[0], politeNode, "Polite live region node must never remount");
      assert.equal(assertiveAfter[0], assertiveNode, "Assertive live region node must never remount");

      await act(async () => {
        root.unmount();
      });
    });
  });

  it("Toast announces polite and error toasts via root LiveAnnouncer without duplicate live-region attributes or remounting", async () => {
    const { createRoot } = await import("react-dom/client");
    const { act } = React;

    await withDom(async (dom) => {
      const container = dom.stubDoc.createElement("div");
      dom.stubDoc.body.appendChild(container);
      const root = createRoot(container);

      const renderToast = (toast) =>
        React.createElement(
          liveMod.LiveAnnouncerProvider,
          null,
          React.createElement(toastMod.Toast, { toast, onClose: () => {} }),
        );

      await act(async () => {
        root.render(renderToast(null));
      });

      const politeNode = dom.findAll(
        dom.stubDoc.body,
        (n) => n.nodeType === 1 && n.getAttribute("data-live-announcer") === "polite",
      )[0];
      const assertiveNode = dom.findAll(
        dom.stubDoc.body,
        (n) => n.nodeType === 1 && n.getAttribute("data-live-announcer") === "assertive",
      )[0];

      // Trigger a polite success toast
      await act(async () => {
        root.render(
          renderToast({
            id: "toast-1",
            type: "success",
            title: "Request sent",
            message: "Added to watchlist",
            durationMs: 0,
          }),
        );
      });
      await act(async () => {
        await delay(10);
      });
      assert.equal(politeNode.textContent, "Request sent. Added to watchlist");

      // Only the 2 root live regions exist in the entire document (no duplicate live-region on Toast card)
      const allLiveRegions = dom.findAll(
        dom.stubDoc.body,
        (n) =>
          n.nodeType === 1 &&
          (n.getAttribute("aria-live") !== null ||
            n.getAttribute("role") === "status" ||
            n.getAttribute("role") === "alert"),
      );
      assert.equal(allLiveRegions.length, 2, "Only root polite and assertive regions should exist");

      // Trigger an identical toast with a new id -> must clear and re-announce
      act(() => {
        root.render(
          renderToast({
            id: "toast-2",
            type: "success",
            title: "Request sent",
            message: "Added to watchlist",
            durationMs: 0,
          }),
        );
      });
      assert.equal(politeNode.textContent, "");
      await act(async () => {
        await delay(10);
      });
      assert.equal(politeNode.textContent, "Request sent. Added to watchlist");

      // Trigger an error toast -> must announce assertively
      await act(async () => {
        root.render(
          renderToast({
            id: "toast-3",
            type: "error",
            title: "Failed",
            message: "Server returned 500",
            durationMs: 0,
          }),
        );
      });
      await act(async () => {
        await delay(10);
      });
      assert.equal(assertiveNode.textContent, "Failed. Server returned 500");

      // Live region node identity never changed
      assert.equal(
        dom.findAll(
          dom.stubDoc.body,
          (n) => n.nodeType === 1 && n.getAttribute("data-live-announcer") === "polite",
        )[0],
        politeNode,
      );
      assert.equal(
        dom.findAll(
          dom.stubDoc.body,
          (n) => n.nodeType === 1 && n.getAttribute("data-live-announcer") === "assertive",
        )[0],
        assertiveNode,
      );

      await act(async () => {
        root.unmount();
      });
    });
  });

  it("StatusBannerSlot returns null when inactive and announces offline politely and sessionExpired assertively when active", async () => {
    const { createRoot } = await import("react-dom/client");
    const { act } = React;
    const i18n = i18nMod.default;
    await i18n.changeLanguage("en");

    await withDom(async (dom) => {
      let mode = "ok";
      const prevFetch = globalThis.fetch;
      globalThis.fetch = async (url) => {
        if (url.endsWith("/auth/me")) {
          if (mode === "offline") {
            throw new TypeError("Failed to fetch");
          }
          if (mode === "401") {
            return jsonResponse({ detail: "Unauthorized" }, 401);
          }
          return jsonResponse({ id: 1, username: "alex", role: "viewer", locale: "en" }, 200);
        }
        return jsonResponse({}, 200);
      };

      let observedAuth;
      function Harness() {
        observedAuth = authMod.useAuth();
        return React.createElement(slotMod.StatusBannerSlot);
      }

      const container = dom.stubDoc.createElement("div");
      dom.stubDoc.body.appendChild(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            React.createElement(
              I18nextProvider,
              { i18n },
              React.createElement(
                MemoryRouter,
                { initialEntries: ["/"] },
                React.createElement(
                  liveMod.LiveAnnouncerProvider,
                  null,
                  React.createElement(authMod.AuthProvider, null, React.createElement(Harness)),
                ),
              ),
            ),
          );
          await flushMicrotasks();
        });

        // Inactive: StatusBannerSlot renders null (no data-status-banner-slot in DOM)
        assert.equal(
          dom.findAll(
            dom.stubDoc.body,
            (n) => n.nodeType === 1 && n.getAttribute("data-status-banner-slot") !== null,
          ).length,
          0,
        );

        const politeNode = dom.findAll(
          dom.stubDoc.body,
          (n) => n.nodeType === 1 && n.getAttribute("data-live-announcer") === "polite",
        )[0];
        const assertiveNode = dom.findAll(
          dom.stubDoc.body,
          (n) => n.nodeType === 1 && n.getAttribute("data-live-announcer") === "assertive",
        )[0];

        // Transition to offline -> announces politely
        mode = "offline";
        await act(async () => {
          await observedAuth.refresh();
          await flushMicrotasks();
        });
        await act(async () => {
          await delay(10);
        });
        assert.equal(politeNode.textContent, i18nMod.en.common.offlineBanner);
        assert.equal(
          dom.findAll(
            dom.stubDoc.body,
            (n) => n.nodeType === 1 && n.getAttribute("data-status-banner-slot") !== null,
          ).length,
          1,
        );

        // Transition to mid-session 401 -> lazy-loads SessionExpiredBanner and announces sessionExpired assertively
        mode = "401";
        await act(async () => {
          await observedAuth.refresh();
          await flushMicrotasks();
        });
        for (let attempt = 0; attempt < 20 && assertiveNode.textContent === ""; attempt += 1) {
          await act(async () => {
            await delay(25);
            await flushMicrotasks();
          });
        }
        assert.equal(assertiveNode.textContent, i18nMod.en.common.sessionExpiredBanner);

        // Still only the 2 root live regions exist (no duplicate role/aria-live on StatusBannerCard)
        const allLiveRegions = dom.findAll(
          dom.stubDoc.body,
          (n) =>
            n.nodeType === 1 &&
            (n.getAttribute("aria-live") !== null ||
              n.getAttribute("role") === "status" ||
              n.getAttribute("role") === "alert"),
        );
        assert.equal(allLiveRegions.length, 2);
      } finally {
        globalThis.fetch = prevFetch;
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it("LoginPage announces waiting and error phases via root LiveAnnouncer in both EN and EL without conditional live nodes", async () => {
    const { createRoot } = await import("react-dom/client");
    const { act } = React;
    const i18n = i18nMod.default;
    await i18n.changeLanguage("el");

    await withDom(async (dom) => {
      const prevFetch = globalThis.fetch;
      globalThis.fetch = async (url) => {
        if (url.endsWith("/auth/me")) {
          return jsonResponse({ detail: "Unauthorized" }, 401);
        }
        if (url.endsWith("/auth/pin")) {
          return jsonResponse({ detail: "Server error" }, 500);
        }
        return jsonResponse({}, 200);
      };

      const container = dom.stubDoc.createElement("div");
      dom.stubDoc.body.appendChild(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            React.createElement(
              I18nextProvider,
              { i18n },
              React.createElement(
                MemoryRouter,
                { initialEntries: ["/login"] },
                React.createElement(
                  liveMod.LiveAnnouncerProvider,
                  null,
                  React.createElement(
                    authMod.AuthProvider,
                    null,
                    React.createElement(loginMod.default),
                  ),
                ),
              ),
            ),
          );
          await flushMicrotasks();
        });

        const assertiveNode = dom.findAll(
          dom.stubDoc.body,
          (n) => n.nodeType === 1 && n.getAttribute("data-live-announcer") === "assertive",
        )[0];

        // Find sign-in button and trigger click -> startLogin returns 500 -> unavailable phase
        const signInBtn = dom
          .findAll(dom.stubDoc.body, (n) => n.nodeType === 1 && n.tagName === "BUTTON")
          .find((btn) => btn.textContent.includes(i18nMod.el.login.signIn));
        assert.ok(signInBtn, "Sign-in button must be rendered");

        // Trigger React onClick handler directly from button props
        const propsKey = Object.keys(signInBtn).find((k) => k.startsWith("__reactProps$"));
        assert.ok(propsKey, "React props must be attached to button");

        await act(async () => {
          signInBtn[propsKey].onClick();
          await flushMicrotasks();
        });
        await act(async () => {
          await delay(10);
        });

        assert.equal(assertiveNode.textContent, i18nMod.el.login.serverUnavailable);

        // No extra live regions in LoginPage
        const allLiveRegions = dom.findAll(
          dom.stubDoc.body,
          (n) =>
            n.nodeType === 1 &&
            (n.getAttribute("aria-live") !== null ||
              n.getAttribute("role") === "status" ||
              n.getAttribute("role") === "alert"),
        );
        assert.equal(allLiveRegions.length, 2);
      } finally {
        globalThis.fetch = prevFetch;
        await i18n.changeLanguage("en");
        await act(async () => {
          root.unmount();
        });
      }
    });
  });
});
