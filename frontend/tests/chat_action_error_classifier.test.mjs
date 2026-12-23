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
const frontendDir = path.resolve(__dirname, "..");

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

globalThis.window = globalThis;
globalThis.document = {
  hidden: false,
  visibilityState: "visible",
  documentElement: { lang: "en" },
  addEventListener() {},
  removeEventListener() {},
};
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
globalThis.window.localStorage = createMemoryStorage();
globalThis.window.sessionStorage = createMemoryStorage();
globalThis.localStorage = globalThis.window.localStorage;
globalThis.sessionStorage = globalThis.window.sessionStorage;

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

function createStubDom() {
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
      return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
    }
    get textContent() {
      if (this.nodeType === 3 || this.childNodes.length === 0) return this.textContentValue;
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
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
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
    addEventListener() {},
    removeEventListener() {},
  };
  stubDoc.documentElement.ownerDocument = stubDoc;
  stubDoc.body.ownerDocument = stubDoc;

  return { stubDoc, StubHTMLElement };
}

function findAll(node, pred, out = []) {
  if (pred(node)) out.push(node);
  for (const c of node.childNodes ?? []) findAll(c, pred, out);
  return out;
}

const flushMicrotasks = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => queueMicrotask(r));
  }
};

let server;
let apiMod;
let authMod;
let chatErrorsMod;
let chatMod;
let i18nMod;

describe("chat action error classifier and localized recovery", () => {
  before(async () => {
    server = await createServer({
      server: { middlewareMode: true, hmr: false },
      appType: "custom",
      logLevel: "silent",
    });
    apiMod = await server.ssrLoadModule("./src/api.ts");
    authMod = await server.ssrLoadModule("./src/auth.tsx");
    chatErrorsMod = await server.ssrLoadModule("./src/utils/chatErrors.ts");
    chatMod = await server.ssrLoadModule("./src/pages/Chat.tsx");
    i18nMod = await server.ssrLoadModule("./src/i18n.ts");
  });

  after(async () => {
    await server?.close();
  });

  it("classifyChatActionError maps 401, timeout, offline, conversation-scoped 404, and fallbacks", () => {
    const { ApiError, NetworkError, RequestTimeoutError } = apiMod;
    const { classifyChatActionError } = chatErrorsMod;

    // 401 -> unauthorized regardless of detail text or options
    assert.equal(classifyChatActionError(new ApiError(401, "Not signed in")), "unauthorized");
    assert.equal(
      classifyChatActionError(new ApiError(401, "Session no longer valid"), {
        fallbackCode: "escalation_failed",
        conversationScoped: true,
      }),
      "unauthorized",
    );

    // RequestTimeoutError -> request_timeout
    assert.equal(
      classifyChatActionError(new RequestTimeoutError(30_000)),
      "request_timeout",
    );
    assert.equal(
      classifyChatActionError(new RequestTimeoutError(15_000), {
        fallbackCode: "escalation_failed",
      }),
      "request_timeout",
    );

    // NetworkError -> offline
    assert.equal(classifyChatActionError(new NetworkError()), "offline");
    assert.equal(
      classifyChatActionError(new NetworkError("offline"), {
        fallbackCode: "escalation_failed",
      }),
      "offline",
    );

    // 404 -> conversation_not_found only when conversationScoped is true
    assert.equal(
      classifyChatActionError(new ApiError(404, "Conversation not found"), {
        conversationScoped: true,
      }),
      "conversation_not_found",
    );
    assert.equal(
      classifyChatActionError(new ApiError(404, "Conversation not found"), {
        conversationScoped: false,
      }),
      "assistant_error",
    );

    // Other HTTP errors and unknown values -> fallbackCode
    assert.equal(classifyChatActionError(new ApiError(500, "Server error")), "assistant_error");
    assert.equal(
      classifyChatActionError(new ApiError(502, "Bad gateway"), {
        fallbackCode: "escalation_failed",
      }),
      "escalation_failed",
    );
    assert.equal(classifyChatActionError(new Error("boom")), "assistant_error");
    assert.equal(
      classifyChatActionError("unexpected", { fallbackCode: "report_send_failed" }),
      "report_send_failed",
    );
  });

  it("Chat.tsx resolveConfirmation uses classifyChatActionError and never leaks raw ApiError detail", () => {
    const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
    const confirmStart = chatSrc.indexOf("const resolveConfirmation = useCallback(");
    const confirmEnd = chatSrc.indexOf("const checkConfirmationStatus = useCallback(", confirmStart);
    assert.ok(confirmStart !== -1 && confirmEnd > confirmStart, "resolveConfirmation block should exist");
    const block = chatSrc.slice(confirmStart, confirmEnd);

    assert.match(block, /classifyChatActionError\(err,\s*\{[\s\S]*?fallbackCode:\s*"assistant_error"/);
    assert.doesNotMatch(block, /err\.detail/, "resolveConfirmation catch block must not pass raw err.detail");
    assert.match(
      block,
      /resolveConfirmationErrorText\(result, t\)/,
      "HTTP 200 ok: false resolveConfirmationErrorText handling must be preserved",
    );
    assert.match(
      block,
      /resolveConfirmationCatchError\(err,\s*classifiedCode,\s*t\)/,
      "resolveConfirmation catch block should delegate to resolveConfirmationCatchError",
    );
  });

  it("resolveConfirmationErrorText and resolveConfirmationCatchError preserve maintenance copy and Retry-After cooldowns without leaking err.detail", async () => {
    const { ApiError } = apiMod;
    const { resolveConfirmationErrorText, resolveConfirmationCatchError } = chatMod;
    const i18n = i18nMod.default;

    for (const lng of ["en", "el"]) {
      await i18n.changeLanguage(lng);
      const t = i18n.t.bind(i18n);

      const localizedMaintenance =
        lng === "el"
          ? "Το Sonarr είναι σε προγραμματισμένη συντήρηση."
          : "Sonarr is in scheduled maintenance.";
      assert.equal(
        resolveConfirmationErrorText(
          {
            maintenance: true,
            message: localizedMaintenance,
            error_code: "approval_action_failed",
          },
          t,
        ),
        localizedMaintenance,
      );

      const catchBreaker = resolveConfirmationCatchError(
        new ApiError(503, "Raw internal breaker detail", "service_temporarily_unavailable", 18),
        "assistant_error",
        t,
      );
      assert.equal(catchBreaker.error, undefined);
      assert.equal(
        catchBreaker.errorText,
        t("admin.errors.service_temporarily_unavailable_retry", { seconds: 18 }),
      );
      assert.ok(!catchBreaker.errorText.includes("Raw internal breaker detail"));

      const catchCooldown = resolveConfirmationCatchError(
        new ApiError(503, "Raw 503 detail", undefined, 25),
        "assistant_error",
        t,
      );
      assert.deepEqual(catchCooldown, {
        error: "assistant_unavailable:25",
        errorText: undefined,
      });
    }
    await i18n.changeLanguage("en");
  });

  it("ErrorNotice renders localized EN and EL copy for request_timeout, offline, conversation_not_found, and unauthorized", async () => {
    const { stubDoc, StubHTMLElement } = createStubDom();
    const prev = {
      document: globalThis.document,
      HTMLElement: globalThis.HTMLElement,
      HTMLIFrameElement: globalThis.HTMLIFrameElement,
      IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
      fetch: globalThis.fetch,
    };

    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    globalThis.document = stubDoc;
    globalThis.HTMLElement = StubHTMLElement;
    globalThis.HTMLIFrameElement = class extends StubHTMLElement {};
    globalThis.window.HTMLElement = StubHTMLElement;
    globalThis.window.HTMLIFrameElement = globalThis.HTMLIFrameElement;

    const { createRoot } = await import("react-dom/client");
    const { act } = React;
    const i18n = i18nMod.default;
    const container = stubDoc.createElement("div");
    stubDoc.body.appendChild(container);
    const root = createRoot(container);

    try {
      for (const lng of ["en", "el"]) {
        apiMod.clearApiCache();
        globalThis.fetch = async (url) => {
          if (url.endsWith("/auth/me")) {
            return jsonResponse({ id: 1, username: "alex", role: "viewer", locale: lng }, 200);
          }
          if (url.endsWith("/chat/confirm")) {
            return jsonResponse({ detail: "Session no longer valid" }, 401);
          }
          return jsonResponse({}, 200);
        };

        await i18n.changeLanguage(lng);

        const renderNotices = async () => {
          await act(async () => {
            root.render(
              React.createElement(
                I18nextProvider,
                { i18n },
                React.createElement(
                  MemoryRouter,
                  { initialEntries: ["/"] },
                  React.createElement(
                    authMod.AuthProvider,
                    null,
                    React.createElement(
                      "div",
                      null,
                      React.createElement(
                        "div",
                        { "data-testid": "notice-timeout" },
                        React.createElement(chatMod.ErrorNotice, {
                          code: "request_timeout",
                          onRetry: () => {},
                        }),
                      ),
                      React.createElement(
                        "div",
                        { "data-testid": "notice-offline" },
                        React.createElement(chatMod.ErrorNotice, {
                          code: "offline",
                          onRetry: () => {},
                        }),
                      ),
                      React.createElement(
                        "div",
                        { "data-testid": "notice-404" },
                        React.createElement(chatMod.ErrorNotice, {
                          code: "conversation_not_found",
                        }),
                      ),
                      React.createElement(
                        "div",
                        { "data-testid": "notice-401" },
                        React.createElement(chatMod.ErrorNotice, {
                          code: "unauthorized",
                          onRetry: () => {},
                        }),
                      ),
                    ),
                  ),
                ),
              ),
            );
            await flushMicrotasks();
          });
        };

        await renderNotices();

        const timeoutHost = findAll(
          container,
          (n) => n.getAttribute?.("data-testid") === "notice-timeout",
        )[0];
        const offlineHost = findAll(
          container,
          (n) => n.getAttribute?.("data-testid") === "notice-offline",
        )[0];
        const notFoundHost = findAll(
          container,
          (n) => n.getAttribute?.("data-testid") === "notice-404",
        )[0];

        assert.ok(timeoutHost.textContent.includes(i18n.t("common.requestTimeout", { lng })));
        assert.ok(offlineHost.textContent.includes(i18n.t("common.offlineBanner", { lng })));
        assert.ok(
          notFoundHost.textContent.includes(i18n.t("chat.errors.conversation_not_found", { lng })),
        );

        // Trigger a real 401 via api.confirm so AuthProvider marks sessionExpired = true
        await act(async () => {
          await assert.rejects(
            () => apiMod.api.confirm("tok-401", undefined, "request_media"),
            (err) => err instanceof apiMod.ApiError && err.status === 401,
          );
          await flushMicrotasks();
        });

        const unauthHost = findAll(
          container,
          (n) => n.getAttribute?.("data-testid") === "notice-401",
        )[0];
        assert.ok(
          unauthHost.textContent.includes(i18n.t("chat.errors.unauthorized", { lng })),
          `Expected localized unauthorized text in ${lng}`,
        );
        assert.ok(
          !unauthHost.textContent.includes("Session no longer valid"),
          "Must never render raw English detail string",
        );
        const signInBtn = findAll(
          unauthHost,
          (n) => n.tagName === "BUTTON" && n.textContent.includes(i18n.t("chat.errors.signIn", { lng })),
        )[0];
        assert.ok(signInBtn, `Expected inline Sign in button in ${lng} when sessionExpired is true`);

        if (lng === "el") {
          for (const host of [timeoutHost, offlineHost, notFoundHost, unauthHost]) {
            assert.match(host.textContent, /[\u0370-\u03FF]/, "Greek locale must render Greek text");
          }
        }
      }
    } finally {
      await act(async () => {
        root.unmount();
      });
      await i18n.changeLanguage("en");
      globalThis.document = prev.document;
      globalThis.HTMLElement = prev.HTMLElement;
      globalThis.HTMLIFrameElement = prev.HTMLIFrameElement;
      globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
      globalThis.fetch = prev.fetch;
    }
  });
});
