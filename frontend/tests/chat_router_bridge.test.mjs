import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React, { act, memo } from "react";
import { createRoot } from "react-dom/client";
import {
  MemoryRouter,
  useLocation,
  useNavigate,
  useNavigationType,
  useSearchParams,
} from "react-router-dom";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

// ---------------------------------------------------------------------------
// Minimal DOM stubs for React 18 createRoot + act in Node
// ---------------------------------------------------------------------------
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

class FakeNode {
  constructor(nodeType, nodeName, ownerDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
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
    return i >= 0 && i + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[i + 1]
      : null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i > 0 ? this.parentNode.childNodes[i - 1] : null;
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child, beforeNode) {
    if (!beforeNode) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(beforeNode);
    if (idx === -1) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
}

class FakeText extends FakeNode {
  constructor(text, ownerDocument) {
    super(3, "#text", ownerDocument);
    this._value = String(text);
  }
  get nodeValue() {
    return this._value;
  }
  set nodeValue(v) {
    this._value = String(v);
  }
  get data() {
    return this._value;
  }
  set data(v) {
    this._value = String(v);
  }
  get textContent() {
    return this._value;
  }
  set textContent(v) {
    this._value = String(v);
  }
}

class FakeElement extends FakeNode {
  constructor(tagName, ownerDocument) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map();
    this.style = {};
    this._listeners = new Map();
  }
  get className() {
    return this.attributes.get("class") ?? "";
  }
  set className(v) {
    this.attributes.set("class", String(v ?? ""));
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v !== null && v !== undefined && String(v) !== "") {
      this.appendChild(new FakeText(String(v), this.ownerDocument));
    }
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
}

function createFakeDocument() {
  const doc = {
    nodeType: 9,
    nodeName: "#document",
    activeElement: null,
    documentElement: null,
    body: null,
    _listeners: new Map(),
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new FakeElement(tag, doc);
    },
    createTextNode(text) {
      return new FakeText(text, doc);
    },
    createComment() {
      return new FakeNode(8, "#comment", doc);
    },
    addEventListener(type, fn) {
      let set = doc._listeners.get(type);
      if (!set) {
        set = new Set();
        doc._listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      doc._listeners.get(type)?.delete(fn);
    },
  };
  doc.documentElement = new FakeElement("html", doc);
  doc.body = new FakeElement("body", doc);
  doc.documentElement.appendChild(doc.body);
  return doc;
}

const fakeDoc = createFakeDocument();
globalThis.HTMLElement = FakeElement;
globalThis.HTMLIFrameElement = FakeElement;
globalThis.Node = FakeNode;
globalThis.Element = FakeElement;
globalThis.document = fakeDoc;
globalThis.window = globalThis;
globalThis.window.HTMLElement = FakeElement;
globalThis.window.HTMLIFrameElement = FakeElement;
globalThis.window.document = fakeDoc;
globalThis.window.addEventListener ??= () => {};
globalThis.window.removeEventListener ??= () => {};

let server;
let ChatRouterBridge;
let ErrorBoundary;
let i18n;
let Markdown;
let ChatLink;
let useChatNavigation;
let normalizeBasename;
let resolveChatHref;

before(async () => {
  server = await createServer({
    root: frontendDir,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
  });
  const [appMod, boundaryMod, i18nMod, markdownMod, chatNavMod] = await Promise.all([
    server.ssrLoadModule("/src/App.tsx"),
    server.ssrLoadModule("/src/components/ErrorBoundary.tsx"),
    server.ssrLoadModule("/src/i18n.ts"),
    server.ssrLoadModule("/src/components/Markdown.tsx"),
    server.ssrLoadModule("/src/components/ChatNavigationContext.tsx"),
  ]);
  ChatRouterBridge = appMod.ChatRouterBridge;
  ErrorBoundary = boundaryMod.default;
  i18n = i18nMod.default;
  Markdown = markdownMod.default;
  ChatLink = chatNavMod.ChatLink;
  useChatNavigation = chatNavMod.useChatNavigation;
  normalizeBasename = chatNavMod.normalizeBasename;
  resolveChatHref = chatNavMod.resolveChatHref;
  await i18n.changeLanguage("en");
});

after(async () => {
  await server?.close();
});

async function mountInRoot(element) {
  const container = fakeDoc.createElement("div");
  fakeDoc.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  return {
    container,
    async unmount() {
      try {
        await act(async () => {
          root.unmount();
        });
      } catch {
        /* ignore unmount errors in stub DOM */
      }
      if (container.parentNode) container.parentNode.removeChild(container);
    },
  };
}

describe("ChatRouterBridge active-gated isolation", () => {
  it("reduces hidden ChatPage renders from 1 per non-chat navigation/query update to 0", async () => {
    // 1. Baseline: memoized ChatPage subscribing directly to router hooks
    let baselineHiddenRenders = 0;
    const BaselineChat = memo(function BaselineChat({ active }) {
      useLocation();
      useNavigate();
      useNavigationType();
      if (!active) baselineHiddenRenders += 1;
      return React.createElement("div", null, active ? "chat-active" : "chat-hidden");
    });

    // 2. Active-gated bridge: memoized ChatPage receiving frozen props when inactive
    let bridgedHiddenRenders = 0;
    let bridgedTotalRenders = 0;
    const receivedSnapshots = [];
    const seenNavigates = new Set();

    const BridgedChat = memo(function BridgedChat({
      active,
      location,
      navigationType,
      navigate,
    }) {
      bridgedTotalRenders += 1;
      if (!active) bridgedHiddenRenders += 1;
      seenNavigates.add(navigate);
      receivedSnapshots.push({
        active,
        pathname: location.pathname,
        search: location.search,
        state: location.state,
        navigationType,
      });
      return React.createElement("div", null, active ? "chat-active" : "chat-hidden");
    });

    const controls = {
      navigate: null,
      setSearchParams: null,
      location: null,
    };

    function Harness({ useBridge }) {
      const location = useLocation();
      const navigate = useNavigate();
      const [, setSearchParams] = useSearchParams();
      controls.navigate = navigate;
      controls.setSearchParams = setSearchParams;
      controls.location = location;

      const onChat = location.pathname === "/";
      return React.createElement(
        "div",
        { className: onChat ? "visible" : "hidden" },
        useBridge
          ? React.createElement(ChatRouterBridge, {
              active: onChat,
              ChatComponent: BridgedChat,
            })
          : React.createElement(BaselineChat, { active: onChat }),
      );
    }

    async function runNonChatWorkload(useBridge) {
      const mounted = await mountInRoot(
        React.createElement(
          MemoryRouter,
          {
            initialEntries: ["/"],
            future: { v7_startTransition: true, v7_relativeSplatPath: true },
          },
          React.createElement(Harness, { useBridge }),
        ),
      );

      try {
        // Leave "/" for "/requests" (1 active: true -> false transition render)
        await act(async () => {
          controls.navigate("/requests");
        });

        // Reset counters AFTER the single true->false transition so we measure
        // purely hidden renders caused by non-chat navigations and setSearchParams.
        const hiddenBeforeNonChat = useBridge ? bridgedHiddenRenders : baselineHiddenRenders;

        // Non-chat navigations and query updates across /requests, /subtitles, /guides, /admin
        await act(async () => {
          controls.setSearchParams({ tab: "discover" });
        });
        await act(async () => {
          controls.navigate("/subtitles");
        });
        await act(async () => {
          controls.setSearchParams({ view: "library" });
        });
        await act(async () => {
          controls.navigate("/guides");
        });
        await act(async () => {
          controls.setSearchParams({ device: "tvos" });
        });
        await act(async () => {
          controls.navigate("/admin");
        });
        await act(async () => {
          controls.setSearchParams({ tab: "streams" });
        });
        await act(async () => {
          controls.setSearchParams({ tab: "users" });
        });

        const hiddenAfterNonChat = useBridge ? bridgedHiddenRenders : baselineHiddenRenders;
        return hiddenAfterNonChat - hiddenBeforeNonChat;
      } finally {
        await mounted.unmount();
      }
    }

    const baselineNonChatHiddenRenders = await runNonChatWorkload(false);
    const bridgedNonChatHiddenRenders = await runNonChatWorkload(true);

    // 8 non-chat route/query updates after leaving "/":
    // Baseline renders hidden ChatPage on every single one (8 renders).
    assert.equal(
      baselineNonChatHiddenRenders,
      8,
      "Baseline direct-hook ChatPage should render once per non-chat navigation/query update",
    );
    // Active-gated bridge drops hidden renders to 0.
    assert.equal(
      bridgedNonChatHiddenRenders,
      0,
      "ChatRouterBridge must produce 0 hidden ChatPage renders on non-chat navigations and setSearchParams updates",
    );
    // Total renders for bridged chat: 1 initial active mount + 1 true->false transition = 2.
    assert.equal(bridgedTotalRenders, 2);
    // Ref-backed navigate callback must keep strict referential stability.
    assert.equal(seenNavigates.size, 1);
    // Frozen location passed on the true->false transition remains "/".
    assert.equal(receivedSnapshots[1].active, false);
    assert.equal(receivedSnapshots[1].pathname, "/");
  });

  it("delivers fresh ?chat=<id>, contextual state, and POP snapshots on return to / and keeps navigate functional", async () => {
    const snapshots = [];
    const seenNavigates = new Set();
    let chatNavigate = null;

    const SpyChat = memo(function SpyChat({
      active,
      location,
      navigationType,
      navigate,
    }) {
      seenNavigates.add(navigate);
      chatNavigate = navigate;
      snapshots.push({
        active,
        pathname: location.pathname,
        search: location.search,
        state: location.state,
        navigationType,
      });
      return React.createElement("div", null, location.search);
    });

    const controls = { navigate: null, location: null };

    function Harness() {
      const location = useLocation();
      const navigate = useNavigate();
      controls.navigate = navigate;
      controls.location = location;
      return React.createElement(ChatRouterBridge, {
        active: location.pathname === "/",
        ChatComponent: SpyChat,
      });
    }

    const mounted = await mountInRoot(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/"] },
        React.createElement(Harness),
      ),
    );

    try {
      // Leave "/" for "/requests", then return via deep link "/?chat=77"
      await act(async () => {
        controls.navigate("/requests");
      });
      await act(async () => {
        controls.navigate("/?chat=77");
      });

      const deepLinkSnap = snapshots[snapshots.length - 1];
      assert.equal(deepLinkSnap.active, true);
      assert.equal(deepLinkSnap.pathname, "/");
      assert.equal(deepLinkSnap.search, "?chat=77");
      assert.equal(deepLinkSnap.navigationType, "PUSH");

      // Leave "/" for "/admin", then return with contextual handoff state
      await act(async () => {
        controls.navigate("/admin");
      });
      await act(async () => {
        controls.navigate("/", { state: { prompt: "Check my stream" } });
      });

      const handoffSnap = snapshots[snapshots.length - 1];
      assert.equal(handoffSnap.active, true);
      assert.equal(handoffSnap.pathname, "/");
      assert.deepEqual(handoffSnap.state, { prompt: "Check my stream" });
      assert.equal(handoffSnap.navigationType, "PUSH");

      // Verify clearNavState semantics via stableNavigate (replace: true, state: null)
      await act(async () => {
        chatNavigate(
          { pathname: handoffSnap.pathname, search: handoffSnap.search },
          { replace: true, state: null },
        );
      });
      assert.equal(controls.location.pathname, "/");
      assert.equal(controls.location.state, null);

      // Verify syncChatUrl + POP back-navigation via stableNavigate(-1)
      await act(async () => {
        chatNavigate({ pathname: "/", search: "?chat=99" }, { replace: false });
      });
      assert.equal(controls.location.search, "?chat=99");

      await act(async () => {
        chatNavigate(-1);
      });
      const popSnap = snapshots[snapshots.length - 1];
      assert.equal(popSnap.active, true);
      assert.equal(popSnap.pathname, "/");
      assert.equal(popSnap.search, "");
      assert.equal(popSnap.navigationType, "POP");

      // Stable navigate reference never changed across all transitions
      assert.equal(seenNavigates.size, 1);
    } finally {
      await mounted.unmount();
    }
  });

  it("resets chat ErrorBoundary when navigating away from / and back without updating on non-chat navigations", async () => {
    const origError = console.error;
    console.error = () => {};

    let shouldThrow = true;
    let hiddenRenders = 0;

    const FlakyChat = memo(function FlakyChat({ active }) {
      if (!active) hiddenRenders += 1;
      if (active && shouldThrow) {
        throw new Error("Simulated ChatPage render crash");
      }
      return React.createElement("div", { "data-chat": "ok" }, "Chat Healthy");
    });

    const controls = { navigate: null };

    function Harness() {
      const location = useLocation();
      const navigate = useNavigate();
      controls.navigate = navigate;
      const onChat = location.pathname === "/";

      return React.createElement(
        ErrorBoundary,
        { resetKey: onChat ? "chat" : "hidden" },
        React.createElement(ChatRouterBridge, {
          active: onChat,
          ChatComponent: FlakyChat,
        }),
      );
    }

    const mounted = await mountInRoot(
      React.createElement(
        MemoryRouter,
        { initialEntries: ["/"] },
        React.createElement(Harness),
      ),
    );

    try {
      // Initial crash on "/" is caught by ErrorBoundary
      assert.ok(mounted.container.textContent.includes("Something broke on this screen"));

      // Navigate away to "/requests": resetKey changes "chat" -> "hidden" and clears error
      shouldThrow = false;
      await act(async () => {
        controls.navigate("/requests");
      });
      const hiddenAfterLeave = hiddenRenders;

      // Subsequent non-chat navigations do not re-render hidden ChatPage
      await act(async () => {
        controls.navigate("/subtitles");
      });
      await act(async () => {
        controls.navigate("/admin?tab=streams");
      });
      assert.equal(hiddenRenders, hiddenAfterLeave);

      // Returning to "/" renders recovered ChatPage
      await act(async () => {
        controls.navigate("/");
      });
      assert.ok(mounted.container.textContent.includes("Chat Healthy"));
    } finally {
      console.error = origError;
      await mounted.unmount();
    }
  });
});

describe("App.tsx, Chat.tsx, and main.tsx router bridge wiring", () => {
  const appSrc = fs.readFileSync(path.join(frontendDir, "src/App.tsx"), "utf-8");
  const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf-8");
  const mainSrc = fs.readFileSync(path.join(frontendDir, "src/main.tsx"), "utf-8");

  it("removes direct router hooks from Chat.tsx and guards handoff and URL helpers with active", () => {
    const codeOnly = chatSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(codeOnly, /\buseLocation\s*\(/, "Chat.tsx must not call useLocation()");
    assert.doesNotMatch(codeOnly, /\buseNavigate\s*\(/, "Chat.tsx must not call useNavigate()");
    assert.doesNotMatch(
      codeOnly,
      /\buseNavigationType\s*\(/,
      "Chat.tsx must not call useNavigationType()",
    );
    assert.match(
      chatSrc,
      /if\s*\(!activeRef\.current\s*\|\|\s*locationRef\.current\.pathname\s*!==\s*"\/"\)\s*return;/,
      "syncChatUrl must guard against navigating while ChatPage is hidden",
    );
    assert.match(
      chatSrc,
      /useEffect\(\(\)\s*=>\s*\{\s*if\s*\(!active\)\s*return;\s*const\s+state\s*=\s*location\.state/,
      "Contextual handoff effect must exit early when !active",
    );
  });

  it("wires ChatRouterBridge and an onChat-derived ErrorBoundary resetKey in App.tsx while keeping BrowserRouter in main.tsx", () => {
    assert.match(appSrc, /export\s+function\s+ChatRouterBridge\(/);
    assert.match(
      appSrc,
      /<ErrorBoundary\s+resetKey=\{onChat\s*\?\s*"chat"\s*:\s*"hidden"\}\s+onRetry=\{ChatPage\.reset\}>[\s\S]*?<ChatRouterBridge\s+active=\{onChat\}\s*\/>/,
      "App.tsx must use an onChat-derived resetKey and render ChatRouterBridge",
    );
    assert.match(mainSrc, /<BrowserRouter\b/, "main.tsx must keep <BrowserRouter> unchanged");
  });

  it("prevents direct Link or useNavigate value imports from returning to the ChatPage subtree", () => {
    const guardedFiles = [
      "src/pages/Chat.tsx",
      "src/components/ChatWidgets.tsx",
      "src/components/ChatNoticeCards.tsx",
      "src/components/MobileChatNoticeSlot.tsx",
      "src/components/Markdown.tsx",
    ];
    for (const relPath of guardedFiles) {
      const src = fs.readFileSync(path.join(frontendDir, relPath), "utf-8");
      const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      assert.doesNotMatch(
        codeOnly,
        /import\s+(?!type\b)[^;]*\b(?:Link|useNavigate)\b[^;]*from\s+["']react-router-dom["']/,
        `${relPath} must not import Link or useNavigate from react-router-dom`,
      );
      assert.doesNotMatch(
        codeOnly,
        /<Link\b/,
        `${relPath} must use ChatLink instead of React Router <Link>`,
      );
      assert.doesNotMatch(
        codeOnly,
        /\buseNavigate\s*\(/,
        `${relPath} must use ChatNavigationContext instead of calling useNavigate()`,
      );
    }
  });
});

function findElementsByTag(root, tagName) {
  const target = tagName.toUpperCase();
  const matches = [];
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.nodeType === 1 && node.tagName === target) {
      matches.push(node);
    }
    if (Array.isArray(node.childNodes)) {
      for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
        stack.push(node.childNodes[i]);
      }
    }
  }
  return matches;
}

function getReactProps(el) {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? el[key] : null;
}

function invokeReactClick(el, init = {}) {
  const props = getReactProps(el);
  assert.ok(props && typeof props.onClick === "function", "Expected element to have React onClick prop");
  let defaultPrevented = Boolean(init.defaultPrevented);
  const event = {
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...init,
    get defaultPrevented() {
      return defaultPrevented;
    },
    preventDefault() {
      defaultPrevented = true;
    },
  };
  props.onClick(event);
  return event;
}

describe("ChatNavigationContext, Markdown, and ChatLink isolation and behavior", () => {
  it("records zero renders in hidden Markdown and ChatLink during non-chat routes and active query updates", async () => {
    let markdownRenders = 0;
    let chatLinkRenders = 0;
    const seenContextValues = new Set();

    const origMarkdownRender = Markdown.type;
    const origChatLinkRender = ChatLink.render;

    Markdown.type = function TrackedMarkdown(props) {
      markdownRenders += 1;
      return origMarkdownRender(props);
    };
    ChatLink.render = function TrackedChatLink(props, ref) {
      chatLinkRenders += 1;
      return origChatLinkRender(props, ref);
    };

    const ContextProbe = memo(function ContextProbe() {
      const ctx = useChatNavigation();
      seenContextValues.add(ctx);
      return React.createElement(
        "div",
        null,
        React.createElement(
          Markdown,
          { compact: true },
          "See [Apple TV Guide](/guides/apple-tv) or jump to [details](#details).",
        ),
        React.createElement(
          ChatLink,
          { to: "/guides/remote-quality", className: "guide-cta" },
          "Open guide",
        ),
      );
    });

    const BridgedChatWithContent = memo(function BridgedChatWithContent({ location }) {
      return React.createElement(
        "div",
        { "data-search": location.search },
        React.createElement(ContextProbe),
      );
    });

    const controls = { navigate: null, setSearchParams: null, location: null };

    function Harness() {
      const location = useLocation();
      const navigate = useNavigate();
      const [, setSearchParams] = useSearchParams();
      controls.navigate = navigate;
      controls.setSearchParams = setSearchParams;
      controls.location = location;

      return React.createElement(ChatRouterBridge, {
        active: location.pathname === "/",
        ChatComponent: BridgedChatWithContent,
        basename: "/hub/",
      });
    }

    const mounted = await mountInRoot(
      React.createElement(
        MemoryRouter,
        {
          initialEntries: ["/"],
          future: { v7_startTransition: true, v7_relativeSplatPath: true },
        },
        React.createElement(Harness),
      ),
    );

    try {
      assert.equal(markdownRenders, 1);
      assert.equal(chatLinkRenders, 1);
      assert.equal(seenContextValues.size, 1);

      // Active query-parameter updates on "/" must not re-render Markdown or ChatLink
      // or change the ChatNavigationContext identity.
      await act(async () => {
        controls.setSearchParams({ chat: "42" });
      });
      await act(async () => {
        controls.setSearchParams({ chat: "99", focus: "latest" });
      });
      assert.equal(markdownRenders, 1, "Active query updates on / must not re-render Markdown");
      assert.equal(chatLinkRenders, 1, "Active query updates on / must not re-render ChatLink");
      assert.equal(seenContextValues.size, 1, "ChatNavigationContext identity must stay stable");

      // Leave "/" for "/requests" (active: true -> false)
      await act(async () => {
        controls.navigate("/requests");
      });
      const mdAfterLeave = markdownRenders;
      const linkAfterLeave = chatLinkRenders;

      // Non-chat navigations and query updates while active={false}
      await act(async () => {
        controls.navigate("/guides/apple-tv");
      });
      await act(async () => {
        controls.navigate("/requests?status=pending");
      });
      await act(async () => {
        controls.setSearchParams({ status: "approved" });
      });
      await act(async () => {
        controls.navigate("/account");
      });

      assert.equal(
        markdownRenders - mdAfterLeave,
        0,
        "Hidden Markdown must record 0 renders on non-chat route/query updates",
      );
      assert.equal(
        chatLinkRenders - linkAfterLeave,
        0,
        "Hidden ChatLink must record 0 renders on non-chat route/query updates",
      );
      assert.equal(seenContextValues.size, 1);
    } finally {
      Markdown.type = origMarkdownRender;
      ChatLink.render = origChatLinkRender;
      await mounted.unmount();
    }
  });

  it("resolves basename hrefs, performs SPA navigation on primary clicks, and respects modifier/middle clicks and ref forwarding", async () => {
    const linkRef = React.createRef();
    const controls = { location: null, historyMoves: 0 };

    const ChatWithLinks = memo(function ChatWithLinks() {
      return React.createElement(
        "div",
        null,
        React.createElement(
          Markdown,
          { compact: true },
          "Check [Apple TV](/guides/apple-tv) and [Section](#details).",
        ),
        React.createElement(
          ChatLink,
          {
            ref: linkRef,
            to: "/guides/subtitles",
            "aria-label": "Open subtitles guide",
            className: "btn-guide",
            replace: true,
          },
          "Subtitles Guide",
        ),
        React.createElement(
          ChatLink,
          {
            to: "/guides/blank",
            target: "_blank",
          },
          "External Target",
        ),
      );
    });

    function Harness() {
      const location = useLocation();
      controls.location = location;
      return React.createElement(ChatRouterBridge, {
        active: location.pathname === "/",
        ChatComponent: ChatWithLinks,
        basename: "/hub/",
      });
    }

    const mounted = await mountInRoot(
      React.createElement(
        MemoryRouter,
        {
          initialEntries: ["/"],
          future: { v7_startTransition: true, v7_relativeSplatPath: true },
        },
        React.createElement(Harness),
      ),
    );

    try {
      const anchors = findElementsByTag(mounted.container, "a");
      assert.equal(anchors.length, 4);

      const [mdGuideAnchor, mdHashAnchor, chatLinkAnchor, blankAnchor] = anchors;

      // Basename href resolution
      assert.equal(mdGuideAnchor.getAttribute("href"), "/hub/guides/apple-tv");
      assert.equal(mdHashAnchor.getAttribute("href"), "#details");
      assert.equal(chatLinkAnchor.getAttribute("href"), "/hub/guides/subtitles");
      assert.equal(chatLinkAnchor.getAttribute("aria-label"), "Open subtitles guide");
      assert.equal(chatLinkAnchor.className, "btn-guide");
      assert.equal(linkRef.current, chatLinkAnchor);
      assert.equal(blankAnchor.getAttribute("target"), "_blank");

      // Modifier clicks and middle click must NOT call preventDefault() or navigate
      const nonInterceptCases = [
        { metaKey: true },
        { ctrlKey: true },
        { shiftKey: true },
        { altKey: true },
        { button: 1 },
        { defaultPrevented: true },
      ];
      for (const init of nonInterceptCases) {
        const mdEv = invokeReactClick(mdGuideAnchor, init);
        if (!init.defaultPrevented) {
          assert.equal(mdEv.defaultPrevented, false, `Markdown link should not intercept ${JSON.stringify(init)}`);
        }
        assert.equal(controls.location.pathname, "/");

        const clEv = invokeReactClick(chatLinkAnchor, init);
        if (!init.defaultPrevented) {
          assert.equal(clEv.defaultPrevented, false, `ChatLink should not intercept ${JSON.stringify(init)}`);
        }
        assert.equal(controls.location.pathname, "/");
      }

      // target="_blank" must NOT be intercepted
      const blankEv = invokeReactClick(blankAnchor);
      assert.equal(blankEv.defaultPrevented, false);
      assert.equal(controls.location.pathname, "/");

      // Primary unmodified left click on Markdown internal link navigates SPA-style
      let mdClickEv;
      await act(async () => {
        mdClickEv = invokeReactClick(mdGuideAnchor);
      });
      assert.equal(mdClickEv.defaultPrevented, true);
      assert.equal(controls.location.pathname, "/guides/apple-tv");

      // Primary unmodified left click on ChatLink navigates SPA-style (with replace: true)
      let clClickEv;
      await act(async () => {
        clClickEv = invokeReactClick(chatLinkAnchor);
      });
      assert.equal(clClickEv.defaultPrevented, true);
      assert.equal(controls.location.pathname, "/guides/subtitles");
    } finally {
      await mounted.unmount();
    }
  });

  it("falls back cleanly to native anchor navigation outside ChatNavigationContext and normalizes basenames", async () => {
    assert.equal(normalizeBasename("/"), "");
    assert.equal(normalizeBasename("/hub/"), "/hub");
    assert.equal(normalizeBasename("hub/"), "/hub");
    assert.equal(resolveChatHref("/guides/apple-tv", "/hub/"), "/hub/guides/apple-tv");
    assert.equal(resolveChatHref("/hub/guides/apple-tv", "/hub/"), "/hub/guides/apple-tv");
    assert.equal(resolveChatHref("#section", "/hub/"), "#section");
    assert.equal(
      resolveChatHref({ pathname: "/guides/apple-tv", search: "?step=2", hash: "#top" }, "/hub"),
      "/hub/guides/apple-tv?step=2#top",
    );

    const mounted = await mountInRoot(
      React.createElement(
        "div",
        null,
        React.createElement(Markdown, null, "Visit [Guides](/guides/plex)."),
        React.createElement(ChatLink, { to: "/guides/subtitles" }, "Subtitles"),
      ),
    );

    try {
      const [mdAnchor, clAnchor] = findElementsByTag(mounted.container, "a");
      assert.equal(mdAnchor.getAttribute("href"), "/guides/plex");
      assert.equal(clAnchor.getAttribute("href"), "/guides/subtitles");

      const mdEv = invokeReactClick(mdAnchor);
      const clEv = invokeReactClick(clAnchor);
      assert.equal(mdEv.defaultPrevented, false);
      assert.equal(clEv.defaultPrevented, false);
    } finally {
      await mounted.unmount();
    }
  });
});
