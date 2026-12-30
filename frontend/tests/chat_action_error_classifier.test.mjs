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
let confirmCardsMod;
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
    confirmCardsMod = await server.ssrLoadModule("./src/components/ChatConfirmationCards.tsx");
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

    // HTTP 429 -> rate_limited (with Retry-After seconds when present)
    assert.equal(classifyChatActionError(new ApiError(429, "Too many requests")), "rate_limited");
    assert.equal(
      classifyChatActionError(new ApiError(429, "Too many requests", undefined, 30)),
      "rate_limited:30",
    );
    assert.equal(
      classifyChatActionError(new ApiError(429, "Too many requests", undefined, 12.2)),
      "rate_limited:12",
    );

    // HTTP 503 with positive Retry-After -> assistant_unavailable:<seconds>; without -> fallbackCode
    assert.equal(
      classifyChatActionError(
        new ApiError(503, "Circuit breaker open", "service_temporarily_unavailable", 45),
      ),
      "assistant_unavailable:45",
    );
    assert.equal(
      classifyChatActionError(new ApiError(503, "Service unavailable")),
      "assistant_error",
    );
    assert.equal(
      classifyChatActionError(new ApiError(503, "Service unavailable", undefined, 0)),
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

  it("resolveConfirmationApiErrorMessage resolves admin, requests, and subtitles error codes with Retry-After in EN and EL", () => {
    const { ApiError } = apiMod;
    const { resolveConfirmationApiErrorMessage } = chatErrorsMod;
    const i18n = i18nMod.default;

    for (const lng of ["en", "el"]) {
      const t = i18n.getFixedT(lng);

      // requests.errors primary + cross-namespace
      const reqErr = new ApiError(400, "Raw watchlist detail", "watchlist_add_failed");
      assert.equal(
        resolveConfirmationApiErrorMessage(reqErr, t, "request_media"),
        t("requests.errors.watchlist_add_failed"),
      );

      // subtitles.errors prioritized for subtitle confirmations with Retry-After
      const subErr = new ApiError(503, "Raw bazarr detail", "service_temporarily_unavailable", 45);
      assert.equal(
        resolveConfirmationApiErrorMessage(subErr, t, "request_subtitles"),
        t("subtitles.errors.service_temporarily_unavailable_retry", { seconds: 45 }),
      );

      // admin.errors prioritized for admin confirmations
      const adminErr = new ApiError(403, "Raw admin detail", "admin_required");
      assert.equal(
        resolveConfirmationApiErrorMessage(adminErr, t, "admin_fix_stuck_download"),
        t("admin.errors.admin_required"),
      );

      // Cross-namespace fallback works when kind namespace does not contain the code
      assert.equal(
        resolveConfirmationApiErrorMessage(reqErr, t, "admin_fix_stuck_download"),
        t("requests.errors.watchlist_add_failed"),
      );

      // Unknown error codes return undefined and never leak raw detail
      const unknownErr = new ApiError(500, "Sensitive traceback detail", "unknown_code_xyz");
      assert.equal(resolveConfirmationApiErrorMessage(unknownErr, t, "request_media"), undefined);

      if (lng === "el") {
        assert.match(
          resolveConfirmationApiErrorMessage(subErr, t, "request_subtitles"),
          /[\u0370-\u03FF]/,
        );
      }
    }
  });

  it("Chat.tsx resolveConfirmation uses classifyChatActionError, scopes errors to confirmations, and never leaks raw ApiError detail", () => {
    const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
    const confirmStart = chatSrc.indexOf("const resolveConfirmation = useCallback(");
    const confirmEnd = chatSrc.indexOf("const checkConfirmationStatus = useCallback(", confirmStart);
    assert.ok(confirmStart !== -1 && confirmEnd > confirmStart, "resolveConfirmation block should exist");
    const block = chatSrc.slice(confirmStart, confirmEnd);

    assert.match(block, /classifyChatActionError\(err,\s*\{[\s\S]*?fallbackCode:\s*"assistant_error"/);
    assert.match(block, /resolveConfirmationApiErrorMessage\(err,\s*t,\s*targetConfirm\.kind\)/);
    assert.match(block, /errorCode:\s*classifiedCode/);
    assert.doesNotMatch(
      block,
      /\berror:\s*(?:classifiedCode|localizedAdminError)/,
      "resolveConfirmation must not write confirmation errors onto ChatMessage.error",
    );
    assert.doesNotMatch(block, /err\.detail/, "resolveConfirmation catch block must not pass raw err.detail");
    assert.match(
      block,
      /resolveConfirmationErrorText\(result, t\)/,
      "HTTP 200 ok: false resolveConfirmationErrorText handling must be preserved",
    );
  });

  it("resolveConfirmationErrorText preserves the localized maintenance copy", async () => {
    const { resolveConfirmationErrorText } = chatMod;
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

  it("ConfirmationCard renders card-scoped 401/429/503/500 notices, disables buttons during cooldown, and retries with selected candidate in EN and EL", async () => {
    const { stubDoc, StubHTMLElement } = createStubDom();
    const prev = {
      document: globalThis.document,
      HTMLElement: globalThis.HTMLElement,
      HTMLIFrameElement: globalThis.HTMLIFrameElement,
      IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
      fetch: globalThis.fetch,
      setInterval: globalThis.window.setInterval,
      clearInterval: globalThis.window.clearInterval,
    };

    const activeTimers = new Map();
    let nextTimerId = 1;
    globalThis.window.setInterval = (fn) => {
      const id = nextTimerId++;
      activeTimers.set(id, fn);
      return id;
    };
    globalThis.window.clearInterval = (id) => {
      activeTimers.delete(id);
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
    const { ConfirmationCard } = confirmCardsMod;
    const { resolveConfirmationApiErrorMessage } = chatErrorsMod;
    const container = stubDoc.createElement("div");
    stubDoc.body.appendChild(container);
    const root = createRoot(container);

    const candidates = [
      { rating_key: "rk-1", title: "Dune", year: 2021, media_type: "movie" },
      { rating_key: "rk-2", title: "Dune: Part Two", year: 2024, media_type: "movie" },
    ];

    try {
      for (const lng of ["en", "el"]) {
        apiMod.clearApiCache();
        const confirmCalls = [];
        globalThis.fetch = async (url) => {
          if (url.endsWith("/auth/me")) {
            return jsonResponse({ id: 1, username: "alex", role: "viewer", locale: lng }, 200);
          }
          if (url.endsWith("/chat/confirm")) {
            return jsonResponse({ detail: "Session expired raw detail" }, 401);
          }
          return jsonResponse({}, 200);
        };

        await i18n.changeLanguage(lng);
        const t = i18n.getFixedT(lng);

        const renderCard = async (confirmation) => {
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
                    { key: lng },
                    React.createElement(ConfirmationCard, {
                      confirmation,
                      username: "alex",
                      onConfirm: (rk) => confirmCalls.push(rk),
                      onCancel: () => {},
                    }),
                  ),
                ),
              ),
            );
            await flushMicrotasks();
          });
        };

        // 1. 429 rate_limited:30 disables Confirm & Retry and shows localized countdown
        await renderCard({
          token: "tok-429",
          kind: "request_media",
          candidates,
          state: "pending",
          errorCode: "rate_limited:30",
        });

        // Select second candidate
        const radios = findAll(container, (n) => n.getAttribute?.("role") === "radio");
        assert.equal(radios.length, 2);
        await act(async () => {
          radios[1].dispatchEvent({ type: "click", bubbles: true });
          await flushMicrotasks();
        });

        const alert429 = findAll(container, (n) => n.getAttribute?.("role") === "alert")[0];
        assert.ok(alert429, "Should render card-scoped alert for 429");
        assert.ok(
          alert429.textContent.includes(
            t("chat.errors.rate_limited_countdown", {
              time: chatErrorsMod.formatCooldownDuration(30, lng),
            }),
          ),
          `Expected localized 429 countdown in ${lng}`,
        );
        const buttons429 = findAll(container, (n) => n.tagName === "BUTTON");
        const retryBtn429 = buttons429.find((b) =>
          b.textContent.includes(
            t("chat.errors.retryIn", { time: chatErrorsMod.formatCooldownDuration(30, lng) }),
          ),
        );
        const confirmBtn429 = buttons429.find((b) =>
          b.textContent.includes(t("chat.confirm.requestConfirm")),
        );
        assert.ok(retryBtn429, "Retry button should display cooldown countdown");
        assert.notEqual(
          retryBtn429.getAttribute("disabled"),
          null,
          "Retry button must be disabled during 429 cooldown",
        );
        assert.notEqual(
          confirmBtn429.getAttribute("disabled"),
          null,
          "Confirm button must be disabled during 429 cooldown",
        );

        // 2. 503 service_temporarily_unavailable with Retry-After shows localized cooldown & disables retry
        const err503 = new apiMod.ApiError(
          503,
          "Circuit breaker open",
          "service_temporarily_unavailable",
          25,
        );
        const text503 = resolveConfirmationApiErrorMessage(err503, t, "request_media");
        await renderCard({
          token: "tok-503",
          kind: "request_media",
          candidates,
          state: "pending",
          errorCode: "assistant_unavailable:25",
          errorText: text503,
        });

        const alert503 = findAll(container, (n) => n.getAttribute?.("role") === "alert")[0];
        assert.ok(alert503.textContent.includes(text503), `Expected 503 cooldown message in ${lng}`);
        const retryBtn503 = findAll(container, (n) => n.tagName === "BUTTON").find((b) =>
          b.textContent.includes(
            t("chat.errors.retryIn", { time: chatErrorsMod.formatCooldownDuration(25, lng) }),
          ),
        );
        assert.ok(
          retryBtn503 && retryBtn503.getAttribute("disabled") !== null,
          "503 retry must be disabled while cooling down",
        );

        // 3. 500 error allows clicking Retry and passes the preserved selected candidate ("rk-2")
        await renderCard({
          token: "tok-500",
          kind: "request_media",
          candidates,
          state: "pending",
          errorCode: "assistant_error",
        });

        const retryBtn500 = findAll(container, (n) => n.tagName === "BUTTON").find((b) =>
          b.textContent.includes(t("chat.errors.retryConfirmation")),
        );
        assert.ok(retryBtn500, `Expected confirmation retry button in ${lng}`);
        assert.equal(retryBtn500.getAttribute("disabled"), null);
        await act(async () => {
          retryBtn500.dispatchEvent({ type: "click", bubbles: true });
          await flushMicrotasks();
        });
        assert.deepEqual(confirmCalls, ["rk-2"], "Retry must invoke onConfirm with current candidate selection");

        // 4. 401 shows Sign in while sessionExpired, then post-sign-in confirmation recovery copy
        await renderCard({
          token: "tok-401",
          kind: "request_media",
          candidates,
          state: "pending",
          errorCode: "unauthorized",
        });

        // Before 401 event, sessionExpired is false -> shows confirm_unauthorized_restored + Retry action
        const alertRestored = findAll(container, (n) => n.getAttribute?.("role") === "alert")[0];
        assert.ok(
          alertRestored.textContent.includes(t("chat.errors.confirm_unauthorized_restored")),
          `Expected confirmation post-sign-in copy in ${lng}`,
        );
        assert.ok(
          !alertRestored.textContent.includes(t("chat.errors.unauthorized_restored")),
          "Confirmation card must not tell user to resend a message",
        );

        // Trigger real 401 so AuthProvider sets sessionExpired = true
        await act(async () => {
          await assert.rejects(
            () => apiMod.api.confirm("tok-401", "rk-2", "request_media"),
            (err) => err instanceof apiMod.ApiError && err.status === 401,
          );
          await flushMicrotasks();
        });

        const alert401 = findAll(container, (n) => n.getAttribute?.("role") === "alert")[0];
        assert.ok(alert401.textContent.includes(t("chat.errors.unauthorized")));
        assert.ok(!alert401.textContent.includes("Session expired raw detail"));
        const signInBtn = findAll(container, (n) => n.tagName === "BUTTON").find((b) =>
          b.textContent.includes(t("chat.errors.signIn")),
        );
        assert.ok(signInBtn, `Expected inline Sign in button on ConfirmationCard in ${lng}`);

        if (lng === "el") {
          assert.match(alert401.textContent, /[\u0370-\u03FF]/);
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
      globalThis.window.setInterval = prev.setInterval;
      globalThis.window.clearInterval = prev.clearInterval;
    }
  });

  it("parseCooldownSeconds and isCooldownErrorCode support assistant_rate_limited:<seconds>", () => {
    const { parseCooldownSeconds, isCooldownErrorCode } = chatErrorsMod;

    assert.equal(isCooldownErrorCode("assistant_rate_limited"), false);
    assert.equal(isCooldownErrorCode("assistant_rate_limited:0"), false);
    assert.equal(isCooldownErrorCode("assistant_rate_limited:30"), true);
    assert.equal(isCooldownErrorCode("rate_limited"), false);
    assert.equal(isCooldownErrorCode("rate_limited:15"), true);
    assert.equal(isCooldownErrorCode("assistant_unavailable:0"), false);
    assert.equal(isCooldownErrorCode("assistant_unavailable"), true);
    assert.equal(isCooldownErrorCode("assistant_error"), false);

    assert.equal(parseCooldownSeconds("assistant_rate_limited"), 0);
    assert.equal(parseCooldownSeconds("assistant_rate_limited:0"), 0);
    assert.equal(parseCooldownSeconds("assistant_rate_limited:45"), 45);
    assert.equal(parseCooldownSeconds("assistant_rate_limited:bad"), 0);
    assert.equal(parseCooldownSeconds("rate_limited"), 0);
    assert.equal(parseCooldownSeconds("rate_limited:0"), 0);
    assert.equal(parseCooldownSeconds("assistant_unavailable:0"), 0);
  });

  it("ErrorNotice and ConfirmationCard never show cooldown_ready for zero-cooldown errors and transition to cooldown_ready only after positive countdowns in EN and EL", async () => {
    const { stubDoc, StubHTMLElement } = createStubDom();
    const prev = {
      document: globalThis.document,
      HTMLElement: globalThis.HTMLElement,
      HTMLIFrameElement: globalThis.HTMLIFrameElement,
      IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
      fetch: globalThis.fetch,
      setInterval: globalThis.window.setInterval,
      clearInterval: globalThis.window.clearInterval,
      DateNow: Date.now,
    };

    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    const activeTimers = new Map();
    let nextTimerId = 1;
    globalThis.window.setInterval = (fn) => {
      const id = nextTimerId++;
      activeTimers.set(id, fn);
      return id;
    };
    globalThis.window.clearInterval = (id) => {
      activeTimers.delete(id);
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
    const { ConfirmationCard } = confirmCardsMod;
    const container = stubDoc.createElement("div");
    stubDoc.body.appendChild(container);
    const root = createRoot(container);

    const candidates = [{ rating_key: "rk-1", title: "Dune", year: 2021, media_type: "movie" }];

    try {
      for (const lng of ["en", "el"]) {
        apiMod.clearApiCache();
        globalThis.fetch = async (url) => {
          if (url.endsWith("/auth/me")) {
            return jsonResponse({ id: 1, username: "alex", role: "viewer", locale: lng }, 200);
          }
          return jsonResponse({}, 200);
        };
        await i18n.changeLanguage(lng);
        const t = i18n.getFixedT(lng);
        const cooldownReadyText = t("chat.errors.cooldown_ready");
        const openHelpText = t("chat.errors.openHelp");

        const renderElement = async (el) => {
          await act(async () => {
            root.render(
              React.createElement(
                I18nextProvider,
                { i18n },
                React.createElement(
                  MemoryRouter,
                  { initialEntries: ["/"] },
                  React.createElement(authMod.AuthProvider, { key: lng }, el),
                ),
              ),
            );
            await flushMicrotasks();
          });
        };

        // 1. ErrorNotice with zero-cooldown codes must NEVER render cooldown_ready and must keep Open Help visible.
        const zeroNoticeCases = [
          ["rate_limited", t("chat.errors.rate_limited_generic")],
          ["rate_limited:0", t("chat.errors.rate_limited_generic")],
          ["assistant_unavailable:0", t("chat.errors.assistant_unavailable_generic")],
          ["assistant_rate_limited", t("chat.errors.assistant_rate_limited")],
          ["assistant_rate_limited:0", t("chat.errors.assistant_rate_limited")],
        ];

        for (const [code, expectedCopy] of zeroNoticeCases) {
          await renderElement(
            React.createElement(chatMod.ErrorNotice, { code, onRetry: () => {} }),
          );
          const alertEl = findAll(container, (n) => n.getAttribute?.("role") === "alert")[0];
          assert.ok(alertEl, `Expected alert for ${code} in ${lng}`);
          assert.ok(
            alertEl.textContent.includes(expectedCopy),
            `Expected "${expectedCopy}" for ${code} in ${lng}, got "${alertEl.textContent}"`,
          );
          assert.ok(
            !alertEl.textContent.includes(cooldownReadyText),
            `Must not render cooldown_ready for zero-cooldown code ${code} in ${lng}`,
          );
          assert.ok(
            alertEl.textContent.includes(openHelpText),
            `Expected Open Help link for ${code} in ${lng}`,
          );
        }

        // 2. ConfirmationCard with zero-cooldown codes must NEVER render cooldown_ready.
        const zeroConfirmCases = [
          ["rate_limited", t("chat.errors.confirm_rate_limited")],
          ["rate_limited:0", t("chat.errors.confirm_rate_limited")],
          ["assistant_unavailable:0", t("chat.errors.assistant_unavailable_generic")],
          ["assistant_rate_limited", t("chat.errors.assistant_rate_limited")],
          ["assistant_rate_limited:0", t("chat.errors.assistant_rate_limited")],
        ];

        for (const [errorCode, expectedCopy] of zeroConfirmCases) {
          await renderElement(
            React.createElement(ConfirmationCard, {
              confirmation: {
                token: `tok-${errorCode}`,
                kind: "request_media",
                candidates,
                state: "pending",
                errorCode,
              },
              username: "alex",
              onConfirm: () => {},
              onCancel: () => {},
            }),
          );
          const alertEl = findAll(container, (n) => n.getAttribute?.("role") === "alert")[0];
          assert.ok(alertEl, `Expected confirmation alert for ${errorCode} in ${lng}`);
          assert.ok(
            alertEl.textContent.includes(expectedCopy),
            `Expected "${expectedCopy}" for confirmation ${errorCode} in ${lng}, got "${alertEl.textContent}"`,
          );
          assert.ok(
            !alertEl.textContent.includes(cooldownReadyText),
            `ConfirmationCard must not render cooldown_ready for ${errorCode} in ${lng}`,
          );
        }

        // 3. ErrorNotice positive countdown (assistant_rate_limited:5) disables Retry, then shows cooldown_ready with Retry enabled at 0.
        activeTimers.clear();
        await renderElement(
          React.createElement(chatMod.ErrorNotice, {
            code: "assistant_rate_limited:5",
            onRetry: () => {},
          }),
        );
        let alertEl = findAll(container, (n) => n.getAttribute?.("role") === "alert")[0];
        const expectedCountdown = t("chat.errors.assistant_rate_limited_countdown", {
          time: chatErrorsMod.formatCooldownDuration(5, lng),
        });
        assert.ok(
          alertEl.textContent.includes(expectedCountdown),
          `Expected assistant_rate_limited_countdown in ${lng}, got "${alertEl.textContent}"`,
        );
        let retryBtn = findAll(container, (n) => n.tagName === "BUTTON")[0];
        assert.notEqual(
          retryBtn.getAttribute("disabled"),
          null,
          `Retry must be disabled during countdown in ${lng}`,
        );

        // Advance time past deadline and invoke active interval callback.
        fakeNow += 6_000;
        await act(async () => {
          for (const fn of [...activeTimers.values()]) fn();
          await flushMicrotasks();
        });

        alertEl = findAll(container, (n) => n.getAttribute?.("role") === "alert")[0];
        assert.ok(
          alertEl.textContent.includes(cooldownReadyText),
          `Expected cooldown_ready after positive countdown finishes in ${lng}`,
        );
        retryBtn = findAll(container, (n) => n.tagName === "BUTTON")[0];
        assert.equal(
          retryBtn.getAttribute("disabled"),
          null,
          `Retry must be re-enabled after positive countdown finishes in ${lng}`,
        );

        // 4. ConfirmationCard positive countdown (assistant_unavailable:5) transitions to cooldown_ready and re-enables Retry at 0.
        activeTimers.clear();
        await renderElement(
          React.createElement(ConfirmationCard, {
            confirmation: {
              token: "tok-countdown",
              kind: "request_media",
              candidates,
              state: "pending",
              errorCode: "assistant_unavailable:5",
            },
            username: "alex",
            onConfirm: () => {},
            onCancel: () => {},
          }),
        );
        alertEl = findAll(container, (n) => n.getAttribute?.("role") === "alert")[0];
        assert.ok(
          alertEl.textContent.includes(t("chat.errors.assistant_unavailable", { seconds: 5 })),
          `Expected assistant_unavailable countdown in ${lng}`,
        );
        let confirmRetryBtn = findAll(alertEl, (n) => n.tagName === "BUTTON")[0];
        assert.notEqual(confirmRetryBtn.getAttribute("disabled"), null);

        fakeNow += 6_000;
        await act(async () => {
          for (const fn of [...activeTimers.values()]) fn();
          await flushMicrotasks();
        });

        alertEl = findAll(container, (n) => n.getAttribute?.("role") === "alert")[0];
        assert.ok(
          alertEl.textContent.includes(cooldownReadyText),
          `Expected ConfirmationCard cooldown_ready after positive countdown in ${lng}`,
        );
        confirmRetryBtn = findAll(alertEl, (n) => n.tagName === "BUTTON")[0];
        assert.equal(confirmRetryBtn.getAttribute("disabled"), null);
      }
    } finally {
      await act(async () => {
        root.unmount();
      });
      await i18n.changeLanguage("en");
      Date.now = prev.DateNow;
      globalThis.document = prev.document;
      globalThis.HTMLElement = prev.HTMLElement;
      globalThis.HTMLIFrameElement = prev.HTMLIFrameElement;
      globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
      globalThis.fetch = prev.fetch;
      globalThis.window.setInterval = prev.setInterval;
      globalThis.window.clearInterval = prev.clearInterval;
    }
  });
});
