import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import React, { act, useCallback, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

function spyMemoComponent(Component, label) {
  assert.equal(
    Component?.$$typeof,
    Symbol.for("react.memo"),
    `${label} must be wrapped in React.memo`,
  );
  let count = 0;
  const inner = Component.type;
  let wrappedInner;
  if (inner?.$$typeof === Symbol.for("react.forward_ref")) {
    wrappedInner = React.forwardRef(function SpyForwardRef(props, ref) {
      count += 1;
      return inner.render(props, ref);
    });
  } else {
    wrappedInner = function SpyComponent(props) {
      count += 1;
      return inner(props);
    };
  }
  const Spied = React.memo(wrappedInner, Component.compare);
  return { Component: Spied, getCount: () => count };
}

function installStubDom() {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCancelRAF = globalThis.cancelAnimationFrame;

  const windowListeners = new Map();
  const rootEl = { id: "root", inert: false };
  const mainEl = { id: "main-content", focus() {} };
  let activeElement = null;

  class StubStyle {
    constructor() {
      this.transition = "";
      this.transform = "";
      this.opacity = "";
    }
    setProperty() {}
    getPropertyValue() {
      return "";
    }
    removeProperty() {
      return "";
    }
  }

  class StubNode {
    constructor(nodeType, tagName = "") {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.nodeName = tagName;
      this.childNodes = [];
      this.children = this.childNodes;
      this.parentNode = null;
      this.attributes = new Map();
      this.style = new StubStyle();
      this._listeners = new Map();
      this.ownerDocument = null;
      this.textContentValue = "";
      this.disabled = false;
      this.isConnected = true;
      this.offsetWidth = 320;
      this._className = "";
    }
    get className() {
      return this._className;
    }
    set className(v) {
      this._className = String(v ?? "");
      this.attributes.set("class", this._className);
    }
    get id() {
      return this.attributes.get("id") ?? "";
    }
    set id(v) {
      this.attributes.set("id", String(v));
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
      if (this.nodeType === 1) this.childNodes.length = 0;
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
      if (k === "class") this._className = String(v);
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
      const ev = { target: this, currentTarget: this, preventDefault() {}, ...event };
      let cur = this;
      while (cur) {
        ev.currentTarget = cur;
        for (const fn of [...(cur._listeners.get(ev.type) ?? [])]) {
          fn(ev);
        }
        cur = cur.parentNode;
      }
      return true;
    }
    focus() {
      activeElement = this;
    }
    contains(other) {
      if (other === this) return true;
      return this.childNodes.some((c) => c.contains?.(other));
    }
    getClientRects() {
      return [{ width: 44, height: 44 }];
    }
    getContext() {
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const c of node.childNodes ?? []) {
          if (c.nodeType === 1) {
            if (selector.includes("button") && c.tagName === "BUTTON") out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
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
    get activeElement() {
      return activeElement;
    },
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
    getElementById(id) {
      if (id === "root") return rootEl;
      if (id === "main-content") return mainEl;
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener(type, fn) {
      stubDoc.body.addEventListener(type, fn);
    },
    removeEventListener(type, fn) {
      stubDoc.body.removeEventListener(type, fn);
    },
  };
  stubDoc.documentElement.ownerDocument = stubDoc;
  stubDoc.body.ownerDocument = stubDoc;

  const stubRaf = (fn) => globalThis.setTimeout(fn, 0);
  const stubCancelRaf = (id) => globalThis.clearTimeout(id);

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.HTMLElement = StubHTMLElement;
  globalThis.HTMLIFrameElement = class StubIFrame extends StubHTMLElement {};
  globalThis.document = stubDoc;
  globalThis.requestAnimationFrame = stubRaf;
  globalThis.cancelAnimationFrame = stubCancelRaf;
  globalThis.window = {
    ...globalThis,
    document: stubDoc,
    HTMLElement: StubHTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    requestAnimationFrame: stubRaf,
    cancelAnimationFrame: stubCancelRaf,
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
    addEventListener(type, fn) {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
  };

  function walkNodes(root, predicate, out = []) {
    if (!root) return out;
    if (root.nodeType === 1 && predicate(root)) out.push(root);
    for (const c of root.childNodes ?? []) {
      walkNodes(c, predicate, out);
    }
    return out;
  }

  return {
    document: stubDoc,
    body: stubDoc.body,
    walkNodes,
    restore() {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      globalThis.HTMLElement = prevHTMLElement;
      globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
      globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
      globalThis.requestAnimationFrame = prevRAF;
      globalThis.cancelAnimationFrame = prevCancelRAF;
    },
  };
}

const flushMicrotasks = async (turns = 12) => {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
};

let server;
let i18n;
let buildResolvedApprovalIdsSet;
let buildResolvedEscalationsMap;
let AdminChatWidget;
let ChatWidgets;
let ChatStage;
let ChatStageDots;
let NavBar;
let Drawer;
let MessageBubble;
let ChatNavBar;
let ChatHistoryDrawer;
let useChatHomePrompts;
let ChatBusyContext;

describe("Chat streaming memoization, resolution stabilization, and chrome isolation", () => {
  before(async () => {
    const dom = installStubDom();
    try {
      server = await createServer({
        server: { middlewareMode: true, hmr: false, ws: false },
        optimizeDeps: { noDiscovery: true },
        appType: "custom",
        logLevel: "silent",
      });
      const i18nMod = await server.ssrLoadModule("/src/i18n.ts");
      i18n = i18nMod.default;
      await i18n.changeLanguage("en");

      const escMod = await server.ssrLoadModule("/src/utils/chatEscalations.ts");
      buildResolvedApprovalIdsSet = escMod.buildResolvedApprovalIdsSet;
      buildResolvedEscalationsMap = escMod.buildResolvedEscalationsMap;

      const adminMod = await server.ssrLoadModule("/src/components/AdminChatWidgets.tsx");
      AdminChatWidget = adminMod.AdminChatWidget;
      await adminMod.preloadAllAdminChatWidgets();

      const widgetsMod = await server.ssrLoadModule("/src/components/ChatWidgets.tsx");
      ChatWidgets = widgetsMod.ChatWidgets;
      await widgetsMod.preloadAllUserChatWidgets();

      const effectsMod = await server.ssrLoadModule("/src/components/ChatEffects.tsx");
      ChatStage = effectsMod.ChatStage;
      ChatStageDots = effectsMod.ChatStageDots;

      const navMod = await server.ssrLoadModule("/src/components/NavBar.tsx");
      NavBar = navMod.NavBar;

      const drawerMod = await server.ssrLoadModule("/src/components/Drawer.tsx");
      Drawer = drawerMod.Drawer;

      const busyMod = await server.ssrLoadModule("/src/components/ChatBusyContext.tsx");
      ChatBusyContext = busyMod.ChatBusyContext;

      const chatMod = await server.ssrLoadModule("/src/pages/Chat.tsx");
      MessageBubble = chatMod.MessageBubble;
      ChatNavBar = chatMod.ChatNavBar;
      ChatHistoryDrawer = chatMod.ChatHistoryDrawer;
      useChatHomePrompts = chatMod.useChatHomePrompts;
    } finally {
      dom.restore();
    }
  });

  after(async () => {
    await server?.close();
  });

  it("preserves Set and Map references for resolvedApprovalIds and resolvedEscalations when unchanged, and updates on resolution or chronological override", () => {
    const baseMessages = [
      {
        id: "m1",
        confirmations: [
          {
            kind: "admin_review_pulsarr_approval",
            state: "resolved",
            approval: { request_id: "req-1" },
          },
          {
            kind: "admin_reply_escalation",
            state: "resolved",
            escalation: { escalation_id: 10, status: "open", reply: "Looking into it" },
          },
        ],
      },
      { id: "m2", content: "Streaming chunk 1" },
    ];

    const firstApprovals = buildResolvedApprovalIdsSet(baseMessages);
    const firstEscalations = buildResolvedEscalationsMap(baseMessages);
    assert.deepEqual([...firstApprovals], ["req-1"]);
    assert.deepEqual(firstEscalations.get("10"), { status: "open", reply: "Looking into it" });

    // Simulate 64ms streaming text flush into m2 (new array + new latest message object).
    const flushedMessages = [
      baseMessages[0],
      { id: "m2", content: "Streaming chunk 1 + chunk 2" },
    ];
    const nextApprovals = buildResolvedApprovalIdsSet(flushedMessages, firstApprovals);
    const nextEscalations = buildResolvedEscalationsMap(flushedMessages, firstEscalations);
    assert.equal(nextApprovals, firstApprovals, "resolvedApprovalIds reference must stay identical across text flushes");
    assert.equal(nextEscalations, firstEscalations, "resolvedEscalations reference must stay identical across text flushes");

    // Resolving a new approval returns a new Set reference containing both IDs.
    const withNewApproval = [
      ...flushedMessages,
      {
        id: "m3",
        confirmations: [
          {
            kind: "admin_review_pulsarr_approval",
            state: "resolved",
            approval: { request_id: "req-2" },
          },
        ],
      },
    ];
    const updatedApprovals = buildResolvedApprovalIdsSet(withNewApproval, nextApprovals);
    assert.notEqual(updatedApprovals, nextApprovals);
    assert.deepEqual([...updatedApprovals].sort(), ["req-1", "req-2"]);

    // Chronological override on escalation #10 updates status while preserving prior reply when blank.
    const withEscalationOverride = [
      ...withNewApproval,
      {
        id: "m4",
        confirmations: [
          {
            kind: "admin_reply_escalation",
            state: "resolved",
            escalation: { escalation_id: 10, status: "resolved", reply: "   " },
          },
        ],
      },
    ];
    const updatedEscalations = buildResolvedEscalationsMap(withEscalationOverride, nextEscalations);
    assert.notEqual(updatedEscalations, nextEscalations);
    assert.deepEqual(updatedEscalations.get("10"), {
      status: "resolved",
      reply: "Looking into it",
    });
  });

  it("does not re-render earlier MessageBubble, ChatWidgets, or AdminChatWidget during streaming flushes and updates immediately when an approval or escalation resolves", async () => {
    const dom = installStubDom();
    const container = dom.document.createElement("div");
    dom.body.appendChild(container);
    const root = createRoot(container);

    const approvalsWidget = {
      kind: "admin_approvals",
      items: [
        {
          request_id: "req-42",
          title: "Dune: Part Two",
          media_type: "movie",
          requested_by: "alex",
          status: "pending",
        },
      ],
    };
    const escalationsWidget = {
      kind: "admin_escalations",
      items: [
        {
          id: 77,
          username: "maria",
          summary: "Buffering on Apple TV",
          status: "open",
          admin_reply: null,
          created_at: "2026-12-20T12:00:00Z",
        },
      ],
    };

    const earlierApprovalsMsg = {
      id: "msg-approvals",
      role: "assistant",
      content: "Pending approvals:",
      tools: [],
      widgets: [approvalsWidget],
    };
    const earlierEscalationsMsg = {
      id: "msg-escalations",
      role: "assistant",
      content: "Open escalations:",
      tools: [],
      widgets: [escalationsWidget],
    };

    const spiedApprovalsBubble = spyMemoComponent(MessageBubble, "MessageBubble (approvals)");
    const spiedEscalationsBubble = spyMemoComponent(MessageBubble, "MessageBubble (escalations)");
    const spiedLatestBubble = spyMemoComponent(MessageBubble, "MessageBubble (latest)");
    const spiedChatWidgets = spyMemoComponent(ChatWidgets, "ChatWidgets");
    const spiedAdminApprovals = spyMemoComponent(AdminChatWidget, "AdminChatWidget (approvals)");
    const spiedAdminEscalations = spyMemoComponent(AdminChatWidget, "AdminChatWidget (escalations)");

    let setMessagesExternal;
    const noop = () => {};

    function ThreadHarness() {
      const [messages, setMessages] = useState([
        earlierApprovalsMsg,
        earlierEscalationsMsg,
        { id: "msg-stream", role: "assistant", content: "Checking", tools: [] },
      ]);
      setMessagesExternal = setMessages;

      const prevApprovalsRef = useRef(new Set());
      const resolvedApprovalIds = useMemo(() => {
        const next = buildResolvedApprovalIdsSet(messages, prevApprovalsRef.current);
        prevApprovalsRef.current = next;
        return next;
      }, [messages]);

      const prevEscalationsRef = useRef(new Map());
      const resolvedEscalations = useMemo(() => {
        const next = buildResolvedEscalationsMap(messages, prevEscalationsRef.current);
        prevEscalationsRef.current = next;
        return next;
      }, [messages]);

      const lastAssistantIdx = messages.length - 1;

      return React.createElement(
        I18nextProvider,
        { i18n },
        React.createElement(
          MemoryRouter,
          null,
          React.createElement(
            ChatBusyContext.Provider,
            { value: true },
            React.createElement(
              "div",
              null,
              messages.map((message, idx) => {
                const BubbleComponent =
                  message.id === "msg-approvals"
                    ? spiedApprovalsBubble.Component
                    : message.id === "msg-escalations"
                      ? spiedEscalationsBubble.Component
                      : spiedLatestBubble.Component;
                return React.createElement(BubbleComponent, {
                  key: message.id,
                  message,
                  username: "admin",
                  ownerName: "Owner",
                  isLatestAssistant: idx === lastAssistantIdx,
                  onConfirm: noop,
                  onCancel: noop,
                  onActionPrompt: noop,
                  onEscalate: noop,
                  resolvedApprovalIds: message.widgets?.some((w) => w.kind === "admin_approvals")
                    ? resolvedApprovalIds
                    : undefined,
                  resolvedEscalations: message.widgets?.some((w) => w.kind === "admin_escalations")
                    ? resolvedEscalations
                    : undefined,
                  isBusy: idx === lastAssistantIdx,
                });
              }),
              // Also count ChatWidgets and AdminChatWidget directly under parent re-renders.
              React.createElement(spiedChatWidgets.Component, {
                widgets: earlierApprovalsMsg.widgets,
                onActionPrompt: noop,
                resolvedApprovalIds,
              }),
              React.createElement(spiedAdminApprovals.Component, {
                widget: approvalsWidget,
                onActionPrompt: noop,
                resolvedApprovalIds,
              }),
              React.createElement(spiedAdminEscalations.Component, {
                widget: escalationsWidget,
                onActionPrompt: noop,
                resolvedEscalations,
              }),
            ),
          ),
        ),
      );
    }

    try {
      await act(async () => {
        root.render(React.createElement(ThreadHarness));
        await flushMicrotasks();
      });

      const baseApprovals = spiedApprovalsBubble.getCount();
      const baseEscalations = spiedEscalationsBubble.getCount();
      const baseWidgets = spiedChatWidgets.getCount();
      const baseAdminApprovals = spiedAdminApprovals.getCount();
      const baseAdminEscalations = spiedAdminEscalations.getCount();
      const baseLatest = spiedLatestBubble.getCount();

      // Simulate 5 consecutive 64ms streaming text flushes into the latest assistant message.
      for (let i = 1; i <= 5; i++) {
        await act(async () => {
          setMessagesExternal((prev) => [
            prev[0],
            prev[1],
            { ...prev[2], content: `Checking... token ${i}` },
          ]);
          await flushMicrotasks(4);
        });
      }

      assert.ok(
        spiedLatestBubble.getCount() >= baseLatest + 5,
        "Latest streaming MessageBubble must update on each flush",
      );
      assert.equal(spiedApprovalsBubble.getCount(), baseApprovals, "Earlier admin_approvals MessageBubble must render 0 times during text flushes");
      assert.equal(spiedEscalationsBubble.getCount(), baseEscalations, "Earlier admin_escalations MessageBubble must render 0 times during text flushes");
      assert.equal(spiedChatWidgets.getCount(), baseWidgets, "ChatWidgets must render 0 times during text flushes");
      assert.equal(spiedAdminApprovals.getCount(), baseAdminApprovals, "AdminChatWidget (approvals) must render 0 times during text flushes");
      assert.equal(spiedAdminEscalations.getCount(), baseAdminEscalations, "AdminChatWidget (escalations) must render 0 times during text flushes");

      // Now resolve approval req-42 -> earlier admin_approvals card must re-render and reflect resolved state.
      await act(async () => {
        setMessagesExternal((prev) => [
          ...prev,
          {
            id: "msg-confirm-approval",
            role: "assistant",
            content: "Approved.",
            tools: [],
            confirmations: [
              {
                token: "tok-a",
                kind: "admin_review_pulsarr_approval",
                state: "resolved",
                approval: { request_id: "req-42", title: "Dune: Part Two", action: "approve" },
              },
            ],
          },
        ]);
        await flushMicrotasks(6);
      });

      assert.equal(
        spiedApprovalsBubble.getCount(),
        baseApprovals + 1,
        "Earlier admin_approvals MessageBubble must update immediately when approval resolves",
      );
      assert.equal(
        spiedAdminApprovals.getCount(),
        baseAdminApprovals + 1,
        "AdminChatWidget (approvals) must update immediately when approval resolves",
      );
      assert.equal(
        spiedEscalationsBubble.getCount(),
        baseEscalations,
        "Unrelated earlier admin_escalations MessageBubble must remain idle when only an approval resolves",
      );

      // Now resolve escalation #77 -> earlier admin_escalations card must update immediately with reply text.
      await act(async () => {
        setMessagesExternal((prev) => [
          ...prev,
          {
            id: "msg-confirm-esc",
            role: "assistant",
            content: "Replied.",
            tools: [],
            confirmations: [
              {
                token: "tok-e",
                kind: "admin_reply_escalation",
                state: "resolved",
                escalation: {
                  escalation_id: 77,
                  status: "resolved",
                  reply: "Fixed transcoding profile",
                },
              },
            ],
          },
        ]);
        await flushMicrotasks(6);
      });

      assert.equal(
        spiedEscalationsBubble.getCount(),
        baseEscalations + 1,
        "Earlier admin_escalations MessageBubble must update immediately when escalation resolves",
      );
      assert.equal(
        spiedAdminEscalations.getCount(),
        baseAdminEscalations + 1,
        "AdminChatWidget (escalations) must update immediately when escalation resolves",
      );
      assert.ok(
        container.textContent.includes("Fixed transcoding profile"),
        "AdminEscalationsWidget must display the resolved reply immediately",
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });

  it("does not re-render ChatStage, ChatStageDots, NavBar/ChatNavBar, or closed Drawer/ChatHistoryDrawer during consecutive streaming text flushes", async () => {
    const dom = installStubDom();
    const container = dom.document.createElement("div");
    dom.body.appendChild(container);
    const root = createRoot(container);

    const spiedStage = spyMemoComponent(ChatStage, "ChatStage");
    const spiedStageDots = spyMemoComponent(ChatStageDots, "ChatStageDots");
    const spiedChatNavBar = spyMemoComponent(ChatNavBar, "ChatNavBar");
    const spiedNavBar = spyMemoComponent(NavBar, "NavBar");
    const spiedChatDrawer = spyMemoComponent(ChatHistoryDrawer, "ChatHistoryDrawer");
    const spiedDrawer = spyMemoComponent(Drawer, "Drawer");
    let flushStream;
    let toggleTop;

    const history = [];

    function ChromeHarness() {
      const [streamText, setStreamText] = useState("chunk-0");
      const [atTop, setAtTop] = useState(true);
      flushStream = setStreamText;
      toggleTop = setAtTop;

      const attachHistoryDrawer = useCallback(() => {}, []);
      const openHistory = useCallback(() => {}, []);
      const closeHistory = useCallback(() => {}, []);
      const startNewChat = useCallback(() => {}, []);
      const retryHistory = useCallback(() => {}, []);
      const openConversation = useCallback(() => {}, []);
      const removeConversation = useCallback(() => {}, []);

      const memoLeading = useMemo(() => React.createElement("span", null, "L"), []);
      const memoFooter = useMemo(() => React.createElement("span", null, "F"), []);
      const memoChildren = useMemo(() => React.createElement("span", null, "C"), []);

      return React.createElement(
        I18nextProvider,
        { i18n },
        React.createElement(
          "div",
          null,
          React.createElement("span", { "data-stream": "true" }, streamText),
          React.createElement(spiedStage.Component, { phase: "answering", invokeKey: 1, active: true }),
          React.createElement(spiedStageDots.Component, { phase: "answering", active: true }),
          React.createElement(spiedChatNavBar.Component, {
            atTop,
            canStartNewChat: true,
            openHistory,
            startNewChat,
          }),
          React.createElement(spiedNavBar.Component, {
            title: "Assistant",
            scrolled: !atTop,
            leading: memoLeading,
          }),
          React.createElement(spiedChatDrawer.Component, {
            attachHistoryDrawer,
            showHistory: false,
            historyPeeking: false,
            hasOpenedHistory: false,
            closeHistory,
            history,
            historyLoading: false,
            historyError: false,
            offline: false,
            retryHistory,
            conversationId: 1,
            lang: "en",
            startNewChat,
            openConversation,
            removeConversation,
          }),
          React.createElement(spiedDrawer.Component, {
            open: false,
            peeking: false,
            onClose: closeHistory,
            title: "History",
            footer: memoFooter,
            children: memoChildren,
          }),
        ),
      );
    }

    try {
      await act(async () => {
        root.render(React.createElement(ChromeHarness));
        await flushMicrotasks();
      });

      const s0 = spiedStage.getCount();
      const d0 = spiedStageDots.getCount();
      const n0 = spiedChatNavBar.getCount();
      const rn0 = spiedNavBar.getCount();
      const dw0 = spiedChatDrawer.getCount();
      const rd0 = spiedDrawer.getCount();

      for (let i = 1; i <= 5; i++) {
        await act(async () => {
          flushStream(`chunk-${i}`);
        });
      }

      assert.equal(spiedStage.getCount(), s0, "ChatStage must render 0 times during streaming text flushes");
      assert.equal(spiedStageDots.getCount(), d0, "ChatStageDots must render 0 times during streaming text flushes");
      assert.equal(spiedChatNavBar.getCount(), n0, "ChatNavBar must render 0 times during streaming text flushes");
      assert.equal(spiedNavBar.getCount(), rn0, "NavBar must render 0 times during streaming text flushes");
      assert.equal(spiedChatDrawer.getCount(), dw0, "Closed ChatHistoryDrawer must render 0 times during streaming text flushes");
      assert.equal(spiedDrawer.getCount(), rd0, "Closed Drawer must render 0 times during streaming text flushes");

      // Changing a visible NavBar prop (`atTop`) must update NavBar without touching Drawer or ChatStage.
      await act(async () => {
        toggleTop(false);
      });
      assert.equal(spiedChatNavBar.getCount(), n0 + 1, "ChatNavBar must update when atTop changes");
      assert.equal(spiedNavBar.getCount(), rn0 + 1, "NavBar must update when scrolled changes");
      assert.equal(spiedStage.getCount(), s0, "ChatStage must remain idle when only atTop changes");
      assert.equal(spiedChatDrawer.getCount(), dw0, "Closed ChatHistoryDrawer must remain idle when only atTop changes");
      assert.equal(spiedDrawer.getCount(), rd0, "Closed Drawer must remain idle when only atTop changes");
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });

  it("opens memoized Drawer via NavBar History button click and tracks right-swipe peeking drags through DrawerHandle", async () => {
    const dom = installStubDom();
    const container = dom.document.createElement("div");
    dom.body.appendChild(container);
    const root = createRoot(container);

    let drawerHandle = null;
    let triggerPeek;
    const history = [];

    function DrawerInteractionHarness() {
      const [showHistory, setShowHistory] = useState(false);
      const [historyPeeking, setHistoryPeeking] = useState(false);
      const [hasOpenedHistory, setHasOpenedHistory] = useState(false);
      triggerPeek = setHistoryPeeking;

      const attachHistoryDrawer = useCallback((handle) => {
        drawerHandle = handle;
      }, []);
      const openHistory = useCallback(() => {
        setHasOpenedHistory(true);
        setShowHistory(true);
      }, []);
      const closeHistory = useCallback(() => setShowHistory(false), []);
      const noop = useCallback(() => {}, []);

      return React.createElement(
        I18nextProvider,
        { i18n },
        React.createElement(
          "div",
          null,
          React.createElement(ChatNavBar, {
            atTop: true,
            canStartNewChat: false,
            openHistory,
            startNewChat: noop,
          }),
          React.createElement(ChatHistoryDrawer, {
            attachHistoryDrawer,
            showHistory,
            historyPeeking,
            hasOpenedHistory,
            closeHistory,
            history,
            historyLoading: false,
            historyError: false,
            offline: false,
            retryHistory: noop,
            conversationId: null,
            lang: "en",
            startNewChat: noop,
            openConversation: noop,
            removeConversation: noop,
          }),
        ),
      );
    }

    try {
      await act(async () => {
        root.render(React.createElement(DrawerInteractionHarness));
        await flushMicrotasks();
      });

      assert.ok(drawerHandle && typeof drawerHandle.dragTo === "function", "DrawerHandle ref must be forwarded through memoized Drawer");

      // 1. Right-swipe peeking drag via DrawerHandle before opening via button.
      drawerHandle.dragTo(120);
      await act(async () => {
        triggerPeek(true);
        await flushMicrotasks();
      });
      const peekingDialog = dom.walkNodes(dom.body, (n) => n.getAttribute("role") === "dialog")[0];
      assert.ok(peekingDialog, "Drawer dialog must mount when peeking turns true");
      assert.equal(
        peekingDialog.style.transform,
        "translate3d(-200px, 0, 0)",
        "DrawerHandle dragTo(120) must position panel at 120 - 320 = -200px",
      );

      // End peek and click History button in ChatNavBar to open drawer.
      await act(async () => {
        triggerPeek(false);
        await flushMicrotasks();
      });

      const historyBtn = dom
        .walkNodes(container, (n) => n.tagName === "BUTTON")
        .find((b) => b.getAttribute("aria-label") === i18n.t("chat.history"));
      assert.ok(historyBtn, "History BarButton must render in ChatNavBar");

      await act(async () => {
        // React attaches click handlers on the container; trigger via React's onClick prop fallback or event.
        historyBtn.dispatchEvent({ type: "click", bubbles: true });
        await flushMicrotasks();
      });
      // In stub DOM without full React event delegation synthetic click, verify button click handler directly if needed.
      const reactPropsKey = Object.keys(historyBtn).find((k) => k.startsWith("__reactProps$"));
      if (reactPropsKey && !dom.walkNodes(dom.body, (n) => n.getAttribute("aria-modal") === "true").length) {
        await act(async () => {
          historyBtn[reactPropsKey].onClick();
          await flushMicrotasks();
        });
      }

      const openDialog = dom.walkNodes(dom.body, (n) => n.getAttribute("role") === "dialog")[0];
      assert.ok(openDialog, "Drawer must open on History button click");
      assert.equal(openDialog.getAttribute("aria-modal"), "true", "Open Drawer must expose aria-modal=true");
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });

  it("gates quickAsks and greeting derivations while streaming and updates accurately on empty home, language, and ownerName changes", async () => {
    const dom = installStubDom();
    const container = dom.document.createElement("div");
    dom.body.appendChild(container);
    const root = createRoot(container);

    const origGetHours = Date.prototype.getHours;
    let getHoursCalls = 0;
    Date.prototype.getHours = function () {
      getHoursCalls += 1;
      return 10; // Morning
    };

    let tCalls = 0;
    let activeLang = "en";
    const spyT = (key, opts) => {
      tCalls += 1;
      return i18n.t(key, { ...opts, lng: activeLang });
    };

    let latestResult = null;
    let setHarnessState;

    function HomePromptsHarness() {
      const [state, setState] = useState({
        isHomeVisible: true,
        lang: "en",
        ownerName: "Thanos",
        username: "alex",
        tick: 0,
      });
      setHarnessState = setState;

      latestResult = useChatHomePrompts({
        isHomeVisible: state.isHomeVisible,
        lang: state.lang,
        ownerName: state.ownerName,
        username: state.username,
        t: spyT,
      });

      return React.createElement("div", null, latestResult.greeting);
    }

    try {
      await act(async () => {
        root.render(React.createElement(HomePromptsHarness));
      });

      assert.equal(latestResult.quickAsks.length, 4, "Empty home screen must compute all 4 quickAsks");
      assert.ok(latestResult.quickAsks[3].label.includes("Thanos"));
      assert.ok(latestResult.greeting.includes("alex"));
      assert.equal(getHoursCalls, 1);
      assert.ok(tCalls >= 9, "Initial home render evaluates 8 quickAsk keys + 1 greeting key");

      // Enter active thread (messages.length > 0 -> isHomeVisible: false).
      await act(async () => {
        setHarnessState((s) => ({ ...s, isHomeVisible: false }));
      });
      assert.deepEqual(latestResult.quickAsks, []);
      assert.equal(latestResult.greeting, "");

      const tCallsDuringStreamStart = tCalls;
      const hoursCallsDuringStreamStart = getHoursCalls;

      // Simulate 5 streaming flushes while home screen is hidden.
      for (let tick = 1; tick <= 5; tick++) {
        await act(async () => {
          setHarnessState((s) => ({ ...s, tick }));
        });
      }

      assert.equal(tCalls, tCallsDuringStreamStart, "quickAsks and greeting must not invoke t() during active streaming");
      assert.equal(getHoursCalls, hoursCallsDuringStreamStart, "greeting must not invoke Date#getHours during active streaming");

      // Return to empty home screen with a new ownerName -> recomputes immediately.
      await act(async () => {
        setHarnessState((s) => ({ ...s, isHomeVisible: true, ownerName: "Nikos" }));
      });
      assert.equal(latestResult.quickAsks.length, 4);
      assert.ok(latestResult.quickAsks[3].label.includes("Nikos"), "quickAsks must reflect updated ownerName");

      // Switch language to Greek -> recomputes quickAsks and greeting in Greek.
      activeLang = "el";
      await act(async () => {
        setHarnessState((s) => ({ ...s, lang: "el" }));
      });
      assert.equal(
        latestResult.quickAsks[0].label,
        i18n.t("home.chipStuck", { lng: "el" }),
        "quickAsks must update when language changes",
      );
      assert.equal(
        latestResult.greeting,
        i18n.t("home.morning", { name: "alex", lng: "el" }),
        "greeting must update when language changes",
      );
    } finally {
      Date.prototype.getHours = origGetHours;
      await act(async () => {
        root.unmount();
      });
      dom.restore();
    }
  });
});
