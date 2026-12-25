import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, describe, it } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

// ---------------------------------------------------------------------------
// Minimal DOM harness for React 18 createRoot + act (zero external deps)
// ---------------------------------------------------------------------------
function installStubDom() {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const prevMatchMedia = globalThis.window?.matchMedia;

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
      this.disabled = false;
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
      if (k === "disabled") this.disabled = true;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === "disabled") this.disabled = false;
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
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
      n.ownerDocument = stubDoc;
      n.textContentValue = String(text ?? "");
      return n;
    },
    createComment(text) {
      const n = new StubNode(8, "#comment");
      n.ownerDocument = stubDoc;
      n.textContentValue = String(text ?? "");
      return n;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  stubDoc.documentElement.ownerDocument = stubDoc;
  stubDoc.body.ownerDocument = stubDoc;

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.HTMLElement = StubHTMLElement;
  globalThis.HTMLIFrameElement = class StubIFrame extends StubHTMLElement {};
  globalThis.document = stubDoc;
  globalThis.window = globalThis;
  globalThis.window.addEventListener ??= () => {};
  globalThis.window.removeEventListener ??= () => {};
  globalThis.window.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  });

  return {
    document: stubDoc,
    restore() {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      globalThis.HTMLElement = prevHTMLElement;
      globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
      globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
      if (globalThis.window && prevMatchMedia !== undefined) {
        globalThis.window.matchMedia = prevMatchMedia;
      }
    },
  };
}

function collectButtons(rootNode, out = []) {
  if (!rootNode) return out;
  if (rootNode.tagName === "BUTTON") out.push(rootNode);
  for (const child of rootNode.childNodes ?? []) {
    collectButtons(child, out);
  }
  return out;
}

const flush = async (turns = 10) => {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

// ---------------------------------------------------------------------------
// Load modules via Vite SSR
// ---------------------------------------------------------------------------
let server;
let i18n;
let ChatBusyContext;
let ChatActionButton;
let ChatWidgets;
let AdminChatWidget;
let MessageBubble;
let ErrorNotice;
let AuthProvider;

const originalFetch = globalThis.fetch;

before(async () => {
  if (!globalThis.document) {
    globalThis.document = { documentElement: { lang: "en" } };
  }
  globalThis.window = globalThis;
  globalThis.window.addEventListener ??= () => {};
  globalThis.window.removeEventListener ??= () => {};

  server = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "silent",
  });

  const i18nMod = await server.ssrLoadModule("/src/i18n.ts");
  i18n = i18nMod.default;
  await i18n.changeLanguage("en");

  const busyMod = await server.ssrLoadModule("/src/components/ChatBusyContext.tsx");
  ChatBusyContext = busyMod.ChatBusyContext;
  ChatActionButton = busyMod.ChatActionButton;

  const widgetsMod = await server.ssrLoadModule("/src/components/ChatWidgets.tsx");
  ChatWidgets = widgetsMod.ChatWidgets;

  const adminWidgetsMod = await server.ssrLoadModule("/src/components/AdminChatWidgets.tsx");
  AdminChatWidget = adminWidgetsMod.AdminChatWidget;

  await Promise.all([
    widgetsMod.preloadAllUserChatWidgets(),
    adminWidgetsMod.preloadAllAdminChatWidgets(),
  ]);

  const authMod = await server.ssrLoadModule("/src/auth.tsx");
  AuthProvider = authMod.AuthProvider;

  const chatMod = await server.ssrLoadModule("/src/pages/Chat.tsx");
  MessageBubble = chatMod.MessageBubble;
  ErrorNotice = chatMod.ErrorNotice;

  // Pre-warm lazy chunks so Suspense resolves immediately during mount
  await server.ssrLoadModule("/src/components/Markdown.tsx");
  await server.ssrLoadModule("/src/components/ChatConfirmationCards.tsx");
});

after(async () => {
  globalThis.fetch = originalFetch;
  await server?.close();
});

// ---------------------------------------------------------------------------
// 1. Multi-turn thread memoization & ChatBusyContext toggling
// ---------------------------------------------------------------------------
describe("ChatBusyContext and historical MessageBubble / ChatWidgets memoization", () => {
  it("keeps historical MessageBubble and ChatWidgets at zero re-renders across busy transitions while toggling leaf action buttons", async () => {
    globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : String(input?.url ?? "");
      if (url.endsWith("/auth/me")) {
        return new Response(
          JSON.stringify({ id: 1, username: "alex", role: "admin", locale: "en" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const dom = installStubDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);

    // Instrument the actual memoized render functions to observe true React.memo bail-outs.
    const origMessageBubbleRender = MessageBubble.type;
    const origChatWidgetsRender = ChatWidgets.type;
    const bubbleRenderCounts = new Map();
    let chatWidgetsRenderCount = 0;

    MessageBubble.type = function InstrumentedMessageBubble(props) {
      bubbleRenderCounts.set(
        props.message.id,
        (bubbleRenderCounts.get(props.message.id) ?? 0) + 1,
      );
      return origMessageBubbleRender(props);
    };
    ChatWidgets.type = function InstrumentedChatWidgets(props) {
      chatWidgetsRenderCount += 1;
      return origChatWidgetsRender(props);
    };

    const noop = () => {};
    const messages = [
      {
        id: "msg-hist-widgets",
        role: "assistant",
        content: "Here is the status.",
        tools: [],
        widgets: [
          {
            kind: "media_status",
            title: "Dune",
            year: 2021,
            media_type: "movie",
            on_server: true,
            in_library: true,
            held_by_limit: false,
            resolution: "4K",
          },
          {
            kind: "whats_new",
            recently_added: Array.from({ length: 7 }, (_, i) => ({
              title: `Recent Movie ${i + 1}`,
              year: 2025,
              media_type: "movie",
              added_at: "2026-12-01T12:00:00Z",
            })),
            upcoming: [],
          },
        ],
      },
      {
        id: "msg-hist-admin",
        role: "assistant",
        content: "Admin overview.",
        tools: [],
        widgets: [
          {
            kind: "admin_approvals",
            configured: true,
            items: [
              { id: "ap-1", title: "Severance", media_type: "show", username: "alex" },
            ],
          },
        ],
      },
      {
        id: "msg-hist-error",
        role: "assistant",
        content: "",
        tools: [],
        error: "assistant_unreachable",
        retryPayload: { text: "Try again" },
      },
      {
        id: "msg-hist-confirm",
        role: "assistant",
        content: "Confirm?",
        tools: [],
        confirmations: [
          {
            token: "tok-1",
            kind: "contact_owner",
            state: "pending",
            summary: "Buffering issue",
            sessionCount: 1,
          },
        ],
      },
      {
        id: "msg-latest",
        role: "assistant",
        content: "Latest reply.",
        tools: [],
      },
    ];

    let setBusyExternal;
    function Harness() {
      const [busy, setBusy] = React.useState(false);
      setBusyExternal = setBusy;
      const lastAssistantIdx = messages.length - 1;
      return React.createElement(
        I18nextProvider,
        { i18n },
        React.createElement(
          MemoryRouter,
          null,
          React.createElement(
            AuthProvider,
            null,
            React.createElement(
              ChatBusyContext.Provider,
              { value: busy },
              React.createElement(
                "div",
                { role: "log" },
                messages.map((message, idx) =>
                  React.createElement(MessageBubble, {
                    key: message.id,
                    message,
                    username: "alex",
                    ownerName: "Owner",
                    isLatestAssistant: idx === lastAssistantIdx,
                    onConfirm: noop,
                    onCancel: noop,
                    onActionPrompt: noop,
                    onEscalate: noop,
                    onRetry: noop,
                    canRequest: true,
                    isBusy:
                      busy &&
                      (idx === lastAssistantIdx ||
                        Boolean(message.confirmations?.some((c) => c.state === "pending"))),
                  }),
                ),
              ),
            ),
          ),
        ),
      );
    }

    try {
      await act(async () => {
        root.render(React.createElement(Harness));
        await flush();
      });

      const findActionButtons = () =>
        collectButtons(container).filter((btn) => {
          const aria = btn.getAttribute("aria-label") ?? "";
          const text = btn.textContent ?? "";
          return (
            aria.includes("Check subtitles — Dune") ||
            aria.includes("Approve — Severance") ||
            aria.includes("Reject — Severance") ||
            text.includes("Retry")
          );
        });

      const findShowMoreButtons = () =>
        collectButtons(container).filter((btn) => btn.getAttribute("aria-expanded") !== null);

      const initialActionBtns = findActionButtons();
      assert.ok(
        initialActionBtns.length >= 4,
        `Expected >=4 interactive action buttons (widget, admin, retry), found ${initialActionBtns.length}`,
      );
      for (const btn of initialActionBtns) {
        assert.equal(btn.disabled, false, `Button "${btn.textContent}" should be enabled when idle`);
      }

      // Reset render counters after initial mount and lazy chunk resolution.
      bubbleRenderCounts.clear();
      chatWidgetsRenderCount = 0;

      // Transition 1: beginRequest (busy: false -> true)
      await act(async () => {
        setBusyExternal(true);
      });

      assert.equal(
        bubbleRenderCounts.get("msg-hist-widgets") ?? 0,
        0,
        "Historical widget MessageBubble must have 0 re-renders on busy=true",
      );
      assert.equal(
        bubbleRenderCounts.get("msg-hist-admin") ?? 0,
        0,
        "Historical admin widget MessageBubble must have 0 re-renders on busy=true",
      );
      assert.equal(
        bubbleRenderCounts.get("msg-hist-error") ?? 0,
        0,
        "Historical error MessageBubble must have 0 re-renders on busy=true",
      );
      assert.equal(
        chatWidgetsRenderCount,
        0,
        "Historical ChatWidgets must have 0 re-renders on busy=true",
      );
      assert.ok(
        (bubbleRenderCounts.get("msg-hist-confirm") ?? 0) > 0,
        "Pending confirmation MessageBubble must still update on busy=true",
      );
      assert.ok(
        (bubbleRenderCounts.get("msg-latest") ?? 0) > 0,
        "Latest assistant MessageBubble must still update on busy=true",
      );

      for (const btn of findActionButtons()) {
        assert.equal(
          btn.disabled,
          true,
          `Button "${btn.textContent || btn.getAttribute("aria-label")}" must be disabled while busy`,
        );
      }
      for (const btn of findShowMoreButtons()) {
        assert.equal(
          btn.disabled,
          false,
          "Local expand/collapse button should remain enabled while busy",
        );
      }

      // Transition 2: finishRequest (busy: true -> false)
      bubbleRenderCounts.clear();
      chatWidgetsRenderCount = 0;

      await act(async () => {
        setBusyExternal(false);
      });

      assert.equal(
        bubbleRenderCounts.get("msg-hist-widgets") ?? 0,
        0,
        "Historical widget MessageBubble must have 0 re-renders on busy=false",
      );
      assert.equal(
        bubbleRenderCounts.get("msg-hist-admin") ?? 0,
        0,
        "Historical admin widget MessageBubble must have 0 re-renders on busy=false",
      );
      assert.equal(
        bubbleRenderCounts.get("msg-hist-error") ?? 0,
        0,
        "Historical error MessageBubble must have 0 re-renders on busy=false",
      );
      assert.equal(
        chatWidgetsRenderCount,
        0,
        "Historical ChatWidgets must have 0 re-renders on busy=false",
      );

      for (const btn of findActionButtons()) {
        assert.equal(
          btn.disabled,
          false,
          `Button "${btn.textContent || btn.getAttribute("aria-label")}" must re-enable when idle`,
        );
      }
    } finally {
      await act(async () => {
        root.unmount();
      });
      MessageBubble.type = origMessageBubbleRender;
      ChatWidgets.type = origChatWidgetsRender;
      dom.restore();
    }
  });

  it("preserves optional disabled prop on standalone ChatWidgets, AdminChatWidget, and ErrorNotice without ChatBusyContext.Provider", async () => {
    await i18n.changeLanguage("en");
    const render = (el) =>
      renderToStaticMarkup(
        React.createElement(
          I18nextProvider,
          { i18n },
          React.createElement(
            MemoryRouter,
            null,
            React.createElement(AuthProvider, null, el),
          ),
        ),
      );

    const mediaWidget = {
      kind: "media_status",
      title: "Arrival",
      year: 2016,
      media_type: "movie",
      on_server: true,
      in_library: true,
      held_by_limit: false,
    };
    const disabledWidgetHtml = render(
      React.createElement(ChatWidgets, {
        widgets: [mediaWidget],
        onActionPrompt: () => {},
        disabled: true,
      }),
    );
    assert.match(disabledWidgetHtml, /<button[^>]*disabled=""[^>]*>/);

    const enabledWidgetHtml = render(
      React.createElement(ChatWidgets, {
        widgets: [mediaWidget],
        onActionPrompt: () => {},
        disabled: false,
      }),
    );
    assert.doesNotMatch(enabledWidgetHtml, /<button[^>]*disabled=""[^>]*>/);

    const adminWidget = {
      kind: "admin_escalations",
      items: [{ id: 7, user: "alex", summary: "Stuck", status: "open", created_at: "2026-12-01T10:00:00Z" }],
    };
    const disabledAdminHtml = render(
      React.createElement(AdminChatWidget, {
        widget: adminWidget,
        onActionPrompt: () => {},
        disabled: true,
      }),
    );
    assert.equal((disabledAdminHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? []).length, 2);

    const enabledAdminHtml = render(
      React.createElement(AdminChatWidget, {
        widget: adminWidget,
        onActionPrompt: () => {},
        disabled: false,
      }),
    );
    assert.equal((enabledAdminHtml.match(/<button[^>]*disabled=""[^>]*>/g) ?? []).length, 0);

    const disabledErrorHtml = render(
      React.createElement(ErrorNotice, {
        code: "assistant_unreachable",
        onRetry: () => {},
        disabled: true,
      }),
    );
    assert.match(disabledErrorHtml, /<button[^>]*disabled=""[^>]*>/);

    const enabledErrorHtml = render(
      React.createElement(ErrorNotice, {
        code: "assistant_unreachable",
        onRetry: () => {},
        disabled: false,
      }),
    );
    assert.doesNotMatch(enabledErrorHtml, /<button[^>]*disabled=""[^>]*>/);

    // ChatActionButton also combines context busy=true with local disabled=false
    const contextBusyHtml = render(
      React.createElement(
        ChatBusyContext.Provider,
        { value: true },
        React.createElement(ChatActionButton, { disabled: false }, "Action"),
      ),
    );
    assert.match(contextBusyHtml, /<button[^>]*disabled=""[^>]*>Action<\/button>/);
  });

  it("wires ChatBusyContext.Provider around the message list and restricts MessageBubble isBusy to latest assistant and pending confirmations", () => {
    const chatSrc = fs.readFileSync(new URL("../src/pages/Chat.tsx", import.meta.url), "utf8");
    assert.match(chatSrc, /<ChatBusyContext\.Provider value=\{busy\}>/);
    assert.match(
      chatSrc,
      /isBusy=\{\s*busy &&\s*\(idx === lastAssistantIdx \|\|\s*Boolean\(message\.confirmations\?\.some\(\(c\) => c\.state === "pending"\)\)\)\s*\}/,
      "Chat.tsx must pass isBusy only for latest assistant and pending confirmations",
    );
    assert.doesNotMatch(
      chatSrc,
      /isBusy=\{[\s\S]{0,160}Boolean\(message\.widgets\?\.length\)/,
      "Chat.tsx must not toggle isBusy on historical widget bubbles",
    );
    assert.doesNotMatch(
      chatSrc,
      /isBusy=\{[\s\S]{0,160}Boolean\(message\.error\)/,
      "Chat.tsx must not toggle isBusy on historical error bubbles",
    );
  });
});
