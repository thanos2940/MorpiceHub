import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router-dom";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

const layoutSrc = fs.readFileSync(path.join(frontendDir, "src/components/Layout.tsx"), "utf8");
const layoutReportHostSrc = fs.readFileSync(
  path.join(frontendDir, "src/components/LayoutReportHost.tsx"),
  "utf8",
);
const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
const requestsSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Requests.tsx"), "utf8");
const guidesSrc =
  fs.readFileSync(path.join(frontendDir, "src/pages/Guides.tsx"), "utf8") +
  "\n" +
  fs.readFileSync(path.join(frontendDir, "src/pages/guides/InteractiveGuideViewer.tsx"), "utf8");
const subtitlesSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Subtitles.tsx"), "utf8");
const stuckSrc = fs.readFileSync(path.join(frontendDir, "src/components/StuckNotice.tsx"), "utf8");
const sheetSrc = fs.readFileSync(path.join(frontendDir, "src/components/ReportIssueSheet.tsx"), "utf8");
const baseSheetSrc = fs.readFileSync(path.join(frontendDir, "src/components/Sheet.tsx"), "utf8");
const cardsSrc = fs.readFileSync(path.join(frontendDir, "src/components/ChatConfirmationCards.tsx"), "utf8");
const apiSrc = fs.readFileSync(path.join(frontendDir, "src/api.ts"), "utf8");
const i18nSrc = fs.readFileSync(path.join(frontendDir, "src/i18n.ts"), "utf8");

test("Layout.tsx provides global useReportIssue hook with lazy-loaded ReportIssueSheet and shared useToast", () => {
  assert.match(layoutSrc, /const LayoutReportHost = lazy\(\(\) => import\("\.\/LayoutReportHost"\)\)/);
  assert.match(layoutSrc, /useToast\(\)/);
  assert.match(layoutSrc, /export function useReportIssue\(/);
  assert.match(layoutReportHostSrc, /const ReportIssueSheet = lazy\(\(\) => import\("\.\/ReportIssueSheet"\)\)/);
  assert.match(layoutReportHostSrc, /<ReportIssueSheet[\s\S]*onSubmitted=\{handleReportSubmitted\}/);
  assert.match(layoutSrc, /showToast\(\{/);
});

test("Chat.tsx routes escalation chips and widgets to global report sheet without location.state.escalate", () => {
  assert.match(chatSrc, /const \{ openReportIssue \} = useReportIssue\(\)/);
  // The header no longer carries a report button; the Assistant escalates.
  assert.doesNotMatch(chatSrc, /onClick=\{openReportSheet\}/);
  assert.match(chatSrc, /else if \(resolvedIntent === "escalate"\)[\s\S]*openChatReportSheet\(issueSummary\)/);
  assert.match(chatSrc, /const handleWidgetEscalate = useCallback\([\s\S]*openChatReportSheet\(summary\)/);
  assert.doesNotMatch(chatSrc, /triggerDiscordEscalation/);
  assert.doesNotMatch(chatSrc, /state\.escalate/);
});

test("Requests, Guides, StuckNotice, and Subtitles open the unified report sheet in place", () => {
  assert.match(stuckSrc, /const \{ openReportIssue \} = useReportIssue\(\)/);
  assert.match(stuckSrc, /openReportIssue\(\{ initialSummary: summary \}\)/);
  assert.doesNotMatch(stuckSrc, /state:\s*\{\s*escalate/);

  const requestRowSrc = fs.readFileSync(path.join(frontendDir, "src/components/RequestRow.tsx"), "utf8");
  assert.match(requestsSrc, /const \{ openReportIssue \} = useReportIssue\(\)/);
  assert.match(requestRowSrc, /openReportIssue\(\{ initialSummary: stuckSummary \}\)/);
  assert.doesNotMatch(requestsSrc, /state:\s*\{\s*escalate/);
  assert.doesNotMatch(requestRowSrc, /state:\s*\{\s*escalate/);

  assert.match(guidesSrc, /const \{ openReportIssue \} = useReportIssue\(\)/);
  assert.match(guidesSrc, /openReportIssue\(\{\s*initialSummary: t\("guides\.escalateSummary"/);
  assert.doesNotMatch(guidesSrc, /escalate:\s*t\("guides\.escalateSummary"/);

  assert.match(subtitlesSrc, /const \{ openReportIssue \} = useReportIssue\(\)/);
  assert.match(subtitlesSrc, /api\.escalateSubtitleRequest\(req\.id, summary\)/);
  assert.doesNotMatch(subtitlesSrc, /discordTarget/);
});

test("ReportIssueSheet uses Sheet, read-only preview, optional context/onSubmit, editable textarea, and disables empty submissions", () => {
  assert.match(sheetSrc, /import \{ Sheet \} from "\.\/Sheet"/);
  assert.match(sheetSrc, /api\s*\.\s*escalationPreview\(/);
  assert.match(sheetSrc, /onSubmit\s*\?\s*await onSubmit\(trimmedSummary\)\s*:\s*await api\.submitEscalation\(trimmedSummary, conversationId\)/);
  assert.match(sheetSrc, /\{context && \(/);
  assert.match(sheetSrc, /<textarea[\s\S]*value=\{summary\}/);
  assert.match(sheetSrc, /const canSubmit = trimmedSummary\.length > 0 && !submitting;/);
  assert.match(sheetSrc, /disabled=\{!canSubmit\}/);
  assert.match(
    sheetSrc,
    /\},\s*\[open,\s*requestKey\]\);/,
    "setup useEffect must depend strictly on [open, requestKey]",
  );
});

test("api.ts exposes read-only escalationPreview and direct submitEscalation endpoints", () => {
  assert.match(apiSrc, /escalationPreview:\s*\(signal\?: AbortSignal\)/);
  assert.match(apiSrc, /"\/chat\/escalation-preview"/);
  assert.match(apiSrc, /submitEscalation:\s*\(summary: string, conversationId\?: number \| null\)/);
  assert.match(apiSrc, /"\/chat\/escalate"/);
});

test("in-thread contact_owner confirmation card is preserved in ChatConfirmationCards.tsx", () => {
  assert.match(cardsSrc, /if \(confirmation\.kind === "contact_owner"\)/);
  assert.match(cardsSrc, /t\("triage\.reportSendBtn"\)/);
});

test("bilingual i18n keys for ReportIssueSheet exist in both en and el", () => {
  for (const key of [
    "reportIssuePlaceholder",
    "reportIssueHint",
    "reportDiagnosticsLoading",
    "reportSendFailed",
    "reportSentTitle",
  ]) {
    const matches = i18nSrc.match(new RegExp(`\\b${key}:`, "g")) ?? [];
    assert.equal(matches.length, 2, `Expected ${key} in both en and el dictionaries`);
  }
});

// ---------------------------------------------------------------------------
// Runtime React 18 lifecycle & submission lock regression tests
// ---------------------------------------------------------------------------
function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createStubDom() {
  const windowListeners = new Map();
  const rootEl = { id: "root", inert: false };
  const mainEl = { id: "main-content", focused: false, focus() { this.focused = true; } };
  let activeElement = null;

  class StubText {
    constructor(text) {
      this.nodeType = 3;
      this.nodeValue = String(text);
      this.parentNode = null;
      this.ownerDocument = null;
    }
    get textContent() {
      return this.nodeValue;
    }
    set textContent(v) {
      this.nodeValue = String(v);
    }
  }

  class StubNode {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
      this.nodeType = 1;
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.ownerDocument = null;
      this.isConnected = true;
      this.attributes = new Map();
      this.style = {
        setProperty() {},
        removeProperty() {},
      };
      this.disabled = false;
      this.value = "";
      this.defaultValue = "";
    }
    get firstChild() {
      return this.children[0] ?? null;
    }
    get lastChild() {
      return this.children[this.children.length - 1] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
    }
    get textContent() {
      return this.children.map((c) => c.textContent ?? "").join("");
    }
    set textContent(v) {
      this.children.length = 0;
      if (v !== "" && v != null) {
        const t = new StubText(v);
        t.parentNode = this;
        t.ownerDocument = this.ownerDocument;
        this.children.push(t);
      }
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
      if (name === "disabled") this.disabled = true;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
      if (name === "disabled") this.disabled = false;
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    hasAttribute(name) {
      return this.attributes.has(name);
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, before) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = before ? this.children.indexOf(before) : -1;
      if (idx === -1) {
        this.children.push(child);
      } else {
        this.children.splice(idx, 0, child);
      }
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.children.some((c) => c.contains?.(target));
    }
    focus() {
      activeElement = this;
    }
    blur() {
      if (activeElement === this) activeElement = null;
    }
    getClientRects() {
      return [{ width: 40, height: 40 }];
    }
    querySelectorAll() {
      return [];
    }
    addEventListener() {}
    removeEventListener() {}
  }

  const stubWindow = {
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      windowListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      for (const fn of [...(windowListeners.get(event.type) ?? [])]) {
        fn(event);
      }
      return true;
    },
    matchMedia() {
      return { matches: false, addEventListener() {}, removeEventListener() {} };
    },
    requestAnimationFrame(cb) {
      return setTimeout(cb, 0);
    },
    cancelAnimationFrame(id) {
      clearTimeout(id);
    },
    setTimeout,
    clearTimeout,
    HTMLElement: StubNode,
    HTMLIFrameElement: class extends StubNode {},
  };

  const body = new StubNode("body");
  const stubDocument = {
    nodeType: 9,
    documentElement: { lang: "en" },
    createElement(tag) {
      const node = new StubNode(tag);
      node.ownerDocument = stubDocument;
      return node;
    },
    createElementNS(_ns, tag) {
      const node = new StubNode(tag);
      node.ownerDocument = stubDocument;
      return node;
    },
    createTextNode(text) {
      const node = new StubText(text);
      node.ownerDocument = stubDocument;
      return node;
    },
    getElementById(id) {
      if (id === "root") return rootEl;
      if (id === "main-content") return mainEl;
      return null;
    },
    querySelectorAll() {
      return [];
    },
    get activeElement() {
      return activeElement;
    },
    set activeElement(val) {
      activeElement = val;
    },
    body,
    defaultView: stubWindow,
    addEventListener() {},
    removeEventListener() {},
  };
  body.ownerDocument = stubDocument;

  return { StubNode, stubWindow, stubDocument };
}

function findAll(node, predicate, out = []) {
  if (!node || node.nodeType !== 1) return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children ?? []) {
    findAll(child, predicate, out);
  }
  return out;
}

function getReactProps(node) {
  const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
  return key ? node[key] : {};
}

async function withStubDom(fn) {
  const dom = createStubDom();
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.stubWindow;
  globalThis.document = dom.stubDocument;
  globalThis.HTMLElement = dom.StubNode;
  globalThis.HTMLIFrameElement = dom.stubWindow.HTMLIFrameElement;
  globalThis.requestAnimationFrame = dom.stubWindow.requestAnimationFrame;
  globalThis.cancelAnimationFrame = dom.stubWindow.cancelAnimationFrame;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await fn(dom);
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.HTMLIFrameElement = prev.HTMLIFrameElement;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  }
}

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
  logLevel: "silent",
});

test.after(async () => {
  await server.close();
});

async function loadModules() {
  const i18nMod = await server.ssrLoadModule("./src/i18n.ts");
  const apiMod = await server.ssrLoadModule("./src/api.ts");
  const authMod = await server.ssrLoadModule("./src/auth.tsx");
  const bannerMod = await server.ssrLoadModule("./src/components/SessionExpiredBanner.tsx");
  const sheetMod = await server.ssrLoadModule("./src/components/ReportIssueSheet.tsx");
  const { createRoot } = await import("react-dom/client");
  await i18nMod.default.changeLanguage("en");
  return {
    i18n: i18nMod.default,
    api: apiMod.api,
    clearApiCache: apiMod.clearApiCache,
    ApiError: apiMod.ApiError,
    NetworkError: apiMod.NetworkError,
    RequestTimeoutError: apiMod.RequestTimeoutError,
    AuthProvider: authMod.AuthProvider,
    SessionExpiredBanner: bannerMod.SessionExpiredBanner,
    ReportIssueSheet: sheetMod.default,
    resolveReportIssueError: sheetMod.resolveReportIssueError,
    createRoot,
  };
}

function makeSession(title, player, extra = {}) {
  return {
    session_key: "sess-1",
    title,
    player,
    state: "playing",
    ...extra,
  };
}

test("ReportIssueSheet preserves draft, preview, and single escalationPreview call across fallbackSession and initialSummary updates while open", async () => {
  const { i18n, api, ReportIssueSheet, createRoot } = await loadModules();
  const { act } = React;
  const origPreview = api.escalationPreview;
  const origSubmit = api.submitEscalation;

  try {
    await withStubDom(async (dom) => {
      const previewCalls = [];
      api.escalationPreview = (signal) => {
        const d = createDeferred();
        previewCalls.push({ signal, deferred: d });
        return d.promise;
      };
      api.submitEscalation = async () => ({ ok: true, message: "sent", conversation_id: 1 });

      const container = dom.stubDocument.createElement("div");
      const root = createRoot(container);

      const baseProps = {
        open: true,
        onClose: () => {},
        onSubmitted: () => {},
        username: "alex",
        ownerName: "Owner",
        conversationId: 42,
        initialSummary: "Initial auto summary",
        fallbackSession: makeSession("Dune", "Apple TV"),
      };

      const renderSheet = async (overrides = {}) => {
        await act(async () => {
          root.render(
            React.createElement(
              I18nextProvider,
              { i18n },
              React.createElement(ReportIssueSheet, { ...baseProps, ...overrides }),
            ),
          );
        });
      };

      await renderSheet();
      assert.equal(previewCalls.length, 1, "opening sheet must call escalationPreview once");
      assert.equal(previewCalls[0].signal.aborted, false);

      // Resolve initial preview
      await act(async () => {
        previewCalls[0].deferred.resolve({
          severity: "warning",
          session_count: 1,
          active_stream: { title: "Dune", player: "Apple TV", is_transcoding: true },
        });
      });

      const getTextarea = () => findAll(dom.stubDocument.body, (n) => n.tagName === "TEXTAREA")[0];
      assert.equal(getReactProps(getTextarea()).value, "Initial auto summary");
      assert.ok(dom.stubDocument.body.textContent.includes("Dune · Apple TV"));

      // User types a custom draft
      await act(async () => {
        getReactProps(getTextarea()).onChange({
          target: { value: "Video buffers every 10 seconds on 4K HDR" },
        });
      });
      assert.equal(
        getReactProps(getTextarea()).value,
        "Video buffers every 10 seconds on 4K HDR",
      );

      // Simulate multiple 12s telemetry polls creating new fallbackSession objects and updating initialSummary
      await renderSheet({
        fallbackSession: makeSession("Dune", "Apple TV", { progress_percent: 35 }),
        initialSummary: "Updated auto summary 1",
      });
      await renderSheet({
        fallbackSession: makeSession("Dune", "Apple TV", { progress_percent: 42 }),
        initialSummary: "Updated auto summary 2",
      });

      assert.equal(previewCalls.length, 1, "prop updates while open must not re-fire escalationPreview");
      assert.equal(previewCalls[0].signal.aborted, false, "in-flight/completed preview must not abort");
      assert.equal(
        getReactProps(getTextarea()).value,
        "Video buffers every 10 seconds on 4K HDR",
        "typed draft must survive fallbackSession and initialSummary prop updates",
      );
      assert.ok(
        !dom.stubDocument.body.textContent.includes(i18n.t("triage.reportDiagnosticsLoading")),
        "diagnostics loading state must not flash on prop updates",
      );
      assert.ok(dom.stubDocument.body.textContent.includes("Dune · Apple TV"));

      // Closing and reopening seeds fresh initialSummary and triggers a fresh preview
      await renderSheet({
        open: false,
        initialSummary: "Fresh issue summary",
      });
      await renderSheet({
        open: true,
        initialSummary: "Fresh issue summary",
      });

      assert.equal(previewCalls.length, 2, "reopening sheet must trigger a fresh escalationPreview");
      assert.equal(
        getReactProps(getTextarea()).value,
        "Fresh issue summary",
        "reopening sheet must seed summary from latest initialSummary",
      );

      await act(async () => {
        root.unmount();
      });
    });
  } finally {
    api.escalationPreview = origPreview;
    api.submitEscalation = origSubmit;
  }
});

test("ReportIssueSheet reads latest fallbackSession via ref when escalationPreview fails without clearing draft", async () => {
  const { i18n, api, ReportIssueSheet, createRoot } = await loadModules();
  const { act } = React;
  const origPreview = api.escalationPreview;

  try {
    await withStubDom(async (dom) => {
      const previewDeferred = createDeferred();
      let previewCount = 0;
      api.escalationPreview = () => {
        previewCount += 1;
        return previewDeferred.promise;
      };

      const container = dom.stubDocument.createElement("div");
      const root = createRoot(container);

      const baseProps = {
        open: true,
        onClose: () => {},
        onSubmitted: () => {},
        username: "alex",
        ownerName: "Owner",
        conversationId: null,
        initialSummary: "",
        fallbackSession: makeSession("Old Stream", "Old Player"),
      };

      const renderSheet = async (overrides = {}) => {
        await act(async () => {
          root.render(
            React.createElement(
              I18nextProvider,
              { i18n },
              React.createElement(ReportIssueSheet, { ...baseProps, ...overrides }),
            ),
          );
        });
      };

      await renderSheet();
      const getTextarea = () => findAll(dom.stubDocument.body, (n) => n.tagName === "TEXTAREA")[0];

      // User starts typing while preview is still pending
      await act(async () => {
        getReactProps(getTextarea()).onChange({ target: { value: "Audio out of sync" } });
      });

      // Telemetry poll updates fallbackSession before preview rejects
      await renderSheet({
        fallbackSession: makeSession("Severance S02E01", "LG WebOS"),
      });
      assert.equal(previewCount, 1, "fallbackSession update must not re-fire escalationPreview");

      // Preview now fails -> catch handler should read latest fallbackSessionRef.current
      await act(async () => {
        previewDeferred.reject(new Error("timeout"));
      });

      assert.equal(
        getReactProps(getTextarea()).value,
        "Audio out of sync",
        "draft must remain intact when preview falls back",
      );
      assert.ok(
        dom.stubDocument.body.textContent.includes("Severance S02E01 · LG WebOS"),
        "failed preview must fall back to latest fallbackSession title and player",
      );

      await act(async () => {
        root.unmount();
      });
    });
  } finally {
    api.escalationPreview = origPreview;
  }
});

test("ReportIssueSheet locks submission, textarea, and close controls across mid-flight fallbackSession polls and rapid clicks", async () => {
  const { i18n, api, ApiError, ReportIssueSheet, createRoot } = await loadModules();
  const { act } = React;
  const origPreview = api.escalationPreview;
  const origSubmit = api.submitEscalation;

  try {
    await withStubDom(async (dom) => {
      api.escalationPreview = async () => ({
        severity: "ok",
        session_count: 1,
        active_stream: { title: "Andor", player: "Chrome", is_transcoding: false },
      });

      const submitCalls = [];
      api.submitEscalation = (summary, conversationId) => {
        const d = createDeferred();
        submitCalls.push({ summary, conversationId, deferred: d });
        return d.promise;
      };

      let closeCount = 0;
      const submittedResults = [];
      const container = dom.stubDocument.createElement("div");
      const root = createRoot(container);

      const baseProps = {
        open: true,
        onClose: () => {
          closeCount += 1;
        },
        onSubmitted: (res) => {
          submittedResults.push(res);
        },
        username: "alex",
        ownerName: "Owner",
        conversationId: 7,
        initialSummary: "Subtitles missing on episode 3",
        fallbackSession: makeSession("Andor", "Chrome"),
      };

      const renderSheet = async (overrides = {}) => {
        await act(async () => {
          root.render(
            React.createElement(
              I18nextProvider,
              { i18n },
              React.createElement(ReportIssueSheet, { ...baseProps, ...overrides }),
            ),
          );
        });
      };

      await renderSheet();

      const getButtons = () => findAll(dom.stubDocument.body, (n) => n.tagName === "BUTTON");
      const getTextarea = () => findAll(dom.stubDocument.body, (n) => n.tagName === "TEXTAREA")[0];
      const getSubmitButton = () =>
        getButtons().find((b) =>
          b.textContent.includes(i18n.t("triage.reportSendBtn", { owner: "Owner" })) ||
          b.textContent.includes(i18n.t("triage.reportSendingBtn", { owner: "Owner" })),
        );
      const getCancelButton = () =>
        getButtons().find((b) => b.textContent.includes(i18n.t("common.cancel")));
      const getCloseIconButton = () =>
        getButtons().find((b) => b.getAttribute("aria-label") === i18n.t("common.close"));

      // Trigger rapid double-click before state even settles
      await act(async () => {
        const submitBtn = getSubmitButton();
        getReactProps(submitBtn).onClick();
        getReactProps(submitBtn).onClick();
      });

      assert.equal(submitCalls.length, 1, "rapid double-click must only fire one submitEscalation");
      assert.equal(getReactProps(getSubmitButton()).disabled, true, "submit button must be disabled while submitting");
      assert.equal(getReactProps(getTextarea()).disabled, true, "textarea must be disabled while submitting");
      assert.equal(getReactProps(getCancelButton()).disabled, true, "cancel button must be disabled while submitting");
      assert.equal(getReactProps(getCloseIconButton()).disabled, true, "close button must be disabled while submitting");

      // Simulate telemetry poll arriving mid-request with a new fallbackSession reference
      await renderSheet({
        fallbackSession: makeSession("Andor", "Chrome", { progress_percent: 55 }),
      });

      // Controls must remain locked and Escape/close must be blocked
      assert.equal(getReactProps(getSubmitButton()).disabled, true, "submit button must stay disabled after mid-flight poll");
      assert.equal(getReactProps(getTextarea()).disabled, true, "textarea must stay disabled after mid-flight poll");
      assert.equal(getReactProps(getCancelButton()).disabled, true, "cancel button must stay disabled after mid-flight poll");
      assert.equal(getReactProps(getCloseIconButton()).disabled, true, "close button must stay disabled after mid-flight poll");

      await act(async () => {
        getReactProps(getCancelButton()).onClick();
        getReactProps(getCloseIconButton()).onClick();
        getReactProps(getSubmitButton()).onClick();
      });
      assert.equal(closeCount, 0, "close must remain blocked while submitEscalation is in flight");
      assert.equal(submitCalls.length, 1, "extra submit click after poll must not send duplicate escalation");

      // Reject first request -> error renders, controls unlock, error persists across another poll
      await act(async () => {
        submitCalls[0].deferred.reject(new ApiError(502, "Webhook unavailable"));
      });

      assert.equal(getReactProps(getSubmitButton()).disabled, false, "submit button unlocks after rejection");
      assert.equal(getReactProps(getTextarea()).disabled, false, "textarea unlocks after rejection");
      const localizedFallback = i18n.t("triage.reportSendFailed");
      assert.ok(dom.stubDocument.body.textContent.includes(localizedFallback));
      assert.ok(
        !dom.stubDocument.body.textContent.includes("Webhook unavailable"),
        "raw ApiError.message must never be rendered",
      );

      await renderSheet({
        fallbackSession: makeSession("Andor", "Chrome", { progress_percent: 60 }),
      });
      assert.ok(
        dom.stubDocument.body.textContent.includes(localizedFallback),
        "error message must not be cleared by subsequent fallbackSession polls",
      );

      // Retry submission and resolve cleanly
      await act(async () => {
        getReactProps(getSubmitButton()).onClick();
      });
      assert.equal(submitCalls.length, 2);
      await act(async () => {
        submitCalls[1].deferred.resolve({ ok: true, message: "Reported", conversation_id: 7 });
      });
      assert.equal(submittedResults.length, 1);
      assert.equal(submittedResults[0].ok, true);
      assert.equal(getReactProps(getSubmitButton()).disabled, false);

      await act(async () => {
        root.unmount();
      });
    });
  } finally {
    api.escalationPreview = origPreview;
    api.submitEscalation = origSubmit;
  }
});


test("ReportIssueSheet stacks mobile footer buttons with btn-wrap and shrink-0 icons", () => {
  assert.match(sheetSrc, /flex flex-col-reverse gap-2 sm:flex-row sm:items-stretch/);
  assert.match(sheetSrc, /btn btn-gray btn-wrap w-full sm:w-auto/);
  assert.match(sheetSrc, /btn btn-filled btn-wrap w-full sm:min-w-0 sm:flex-1/);
  assert.doesNotMatch(sheetSrc, /\bbtn-md\b/);
  assert.match(sheetSrc, /<Spinner className="h-\[18px\] w-\[18px\] shrink-0" \/>/);
  assert.match(sheetSrc, /<SendIcon className="h-\[18px\] w-\[18px\] shrink-0" \/>/);
  assert.match(sheetSrc, /<SendIcon className="h-\[18px\] w-\[18px\] shrink-0" \/>/);
});

test("Sheet exposes draggable header slot with 44px fallback grabber and wraps custom headers", () => {
  assert.match(baseSheetSrc, /header\?: ReactNode;/);
  assert.match(
    baseSheetSrc,
    /onPointerDown=\{onPointerDown\}[\s\S]*?\{header \?[\s\S]*?\{header\}/,
    "Sheet must render custom header inside the pointer-drag container",
  );
  assert.match(
    baseSheetSrc,
    /min-h-\[44px\][\s\S]*?sm:hidden/,
    "Sheet must provide a 44px minimum touch hit area around the mobile grabber when no header is rendered",
  );
  assert.match(
    sheetSrc,
    /<Sheet[\s\S]*?header=\{[\s\S]*?<h2 id=\{titleId\}/,
    "ReportIssueSheet must pass its custom header through Sheet's header prop",
  );
  assert.match(
    baseSheetSrc,
    /export function ConfirmSheet[\s\S]*?<Sheet[\s\S]*?header=\{[\s\S]*?<h2 id=\{titleId\}/,
    "ConfirmSheet must pass its title block through Sheet's header prop",
  );
});

test("ReportIssueSheet never renders raw err.message or err.detail", () => {
  assert.doesNotMatch(sheetSrc, /err\.message/, "ReportIssueSheet.tsx must not render raw err.message");
  assert.doesNotMatch(sheetSrc, /err\.detail/, "ReportIssueSheet.tsx must not render raw err.detail");
  assert.match(sheetSrc, /setError\(resolveReportIssueError\(err, t\)\);/);
});

test("triage.reportErrors keys exist in both en and el dictionaries", async () => {
  const { i18n } = await loadModules();
  for (const key of [
    "triage.reportErrors.conversation_not_found",
    "triage.reportErrors.invalid_summary",
    "triage.reportErrors.rate_limited",
  ]) {
    assert.ok(i18n.exists(key, { lng: "en" }), `Missing English key: ${key}`);
    assert.ok(i18n.exists(key, { lng: "el" }), `Missing Greek key: ${key}`);
    assert.match(
      i18n.t(key, { lng: "el" }),
      /[\u0370-\u03FF]/,
      `Expected Greek characters for ${key}`,
    );
  }
});

test("resolveReportIssueError localizes 404, 400, 422, 429, 500, NetworkError, RequestTimeoutError, and unknown errors in en and el", async () => {
  const { i18n, ApiError, NetworkError, RequestTimeoutError, resolveReportIssueError } =
    await loadModules();

  for (const lng of ["en", "el"]) {
    await i18n.changeLanguage(lng);
    const t = i18n.t.bind(i18n);

    // 401 unauthorized (never leaks "Not signed in" or "Session no longer valid")
    const err401NotSignedIn = new ApiError(401, "Not signed in");
    assert.equal(
      resolveReportIssueError(err401NotSignedIn, t),
      t("chat.errors.unauthorized"),
    );
    assert.notEqual(resolveReportIssueError(err401NotSignedIn, t), "Not signed in");

    const err401Expired = new ApiError(401, "Session no longer valid");
    assert.equal(
      resolveReportIssueError(err401Expired, t),
      t("chat.errors.unauthorized"),
    );
    assert.notEqual(resolveReportIssueError(err401Expired, t), "Session no longer valid");
    assert.equal(
      resolveReportIssueError(err401Expired, t, { sessionExpired: false }),
      t("chat.errors.unauthorized_restored"),
    );

    // 404 with structured errorCode
    const err404Structured = new ApiError(404, "Conversation not found", "conversation_not_found");
    assert.equal(
      resolveReportIssueError(err404Structured, t),
      t("triage.reportErrors.conversation_not_found"),
    );

    // 404 without errorCode (status fallback)
    const err404Status = new ApiError(404, "Conversation not found");
    assert.equal(
      resolveReportIssueError(err404Status, t),
      t("triage.reportErrors.conversation_not_found"),
    );

    // 400 without errorCode
    const err400 = new ApiError(400, "Bad request");
    assert.equal(
      resolveReportIssueError(err400, t),
      t("triage.reportErrors.invalid_summary"),
    );

    // 422 FastAPI validation error
    const err422 = new ApiError(422, "Issue description cannot be empty.");
    assert.equal(
      resolveReportIssueError(err422, t),
      t("triage.reportErrors.invalid_summary"),
    );

    // 429 rate limit
    const err429 = new ApiError(429, "Too many requests");
    assert.equal(
      resolveReportIssueError(err429, t),
      t("triage.reportErrors.rate_limited"),
    );

    // 500 server error -> localized fallback, never raw detail
    const err500 = new ApiError(500, "Internal Server Error");
    assert.equal(resolveReportIssueError(err500, t), t("triage.reportSendFailed"));
    assert.notEqual(resolveReportIssueError(err500, t), "Internal Server Error");

    // Unknown errorCode on 502 -> localized fallback
    const errUnknownCode = new ApiError(502, "Upstream proxy failed", "unknown_future_code");
    assert.equal(resolveReportIssueError(errUnknownCode, t), t("triage.reportSendFailed"));

    // NetworkError -> offline banner
    assert.equal(resolveReportIssueError(new NetworkError(), t), t("common.offlineBanner"));

    // RequestTimeoutError -> request timeout
    assert.equal(
      resolveReportIssueError(new RequestTimeoutError(), t),
      t("common.requestTimeout"),
    );

    // Unknown plain Error and non-Error -> localized fallback
    assert.equal(
      resolveReportIssueError(new Error("Raw English failure"), t),
      t("triage.reportSendFailed"),
    );
    assert.equal(resolveReportIssueError("unexpected", t), t("triage.reportSendFailed"));

    if (lng === "el") {
      for (const candidate of [
        err401NotSignedIn,
        err401Expired,
        err404Structured,
        err404Status,
        err400,
        err422,
        err429,
        err500,
        new NetworkError(),
        new RequestTimeoutError(),
        new Error("Raw English failure"),
      ]) {
        assert.match(
          resolveReportIssueError(candidate, t),
          /[\u0370-\u03FF]/,
          "Greek locale must always produce Greek text",
        );
      }
    }
  }

  await i18n.changeLanguage("en");
});

test("ReportIssueSheet aborts in-flight escalationPreview on close and seeds latest initialSummary on reopen", async () => {
  const { i18n, api, ReportIssueSheet, createRoot } = await loadModules();
  const { act } = React;
  const origPreview = api.escalationPreview;

  try {
    await withStubDom(async (dom) => {
      const previewCalls = [];
      api.escalationPreview = (signal) => {
        const d = createDeferred();
        previewCalls.push({ signal, deferred: d });
        return d.promise;
      };

      const container = dom.stubDocument.createElement("div");
      const root = createRoot(container);

      const baseProps = {
        open: true,
        onClose: () => {},
        onSubmitted: () => {},
        username: "alex",
        ownerName: "Owner",
        conversationId: 12,
        initialSummary: "First draft",
        fallbackSession: makeSession("Dune", "Apple TV"),
      };

      const renderSheet = async (overrides = {}) => {
        await act(async () => {
          root.render(
            React.createElement(
              I18nextProvider,
              { i18n },
              React.createElement(ReportIssueSheet, { ...baseProps, ...overrides }),
            ),
          );
        });
      };

      await renderSheet();
      assert.equal(previewCalls.length, 1);
      assert.equal(previewCalls[0].signal.aborted, false);

      const getTextarea = () => findAll(dom.stubDocument.body, (n) => n.tagName === "TEXTAREA")[0];
      await act(async () => {
        getReactProps(getTextarea()).onChange({ target: { value: "Unsaved edit" } });
      });

      // Closing while preview is still pending must abort the request
      await renderSheet({ open: false });
      assert.equal(
        previewCalls[0].signal.aborted,
        true,
        "closing sheet must abort in-flight preview request",
      );

      // Reopening seeds the latest initialSummary and starts a fresh preview request
      await renderSheet({ open: true, initialSummary: "Fresh prompt" });
      assert.equal(previewCalls.length, 2, "reopening sheet must trigger a fresh preview request");
      assert.equal(
        getReactProps(getTextarea()).value,
        "Fresh prompt",
        "reopening sheet must reset summary to the latest initialSummary",
      );

      await act(async () => {
        previewCalls[1].deferred.resolve({ session_count: 0, active_stream: null });
      });
      await act(async () => {
        root.unmount();
      });
    });
  } finally {
    api.escalationPreview = origPreview;
  }
});

test("ReportIssueSheet shows localized 401 inline Sign in recovery in EN and EL, preserves draft, and lets user resubmit after re-auth", async () => {
  const {
    i18n,
    clearApiCache,
    AuthProvider,
    SessionExpiredBanner,
    ReportIssueSheet,
    createRoot,
  } = await loadModules();
  const { act } = React;
  const origFetch = globalThis.fetch;
  const origLocalStorage = globalThis.localStorage;
  const origSessionStorage = globalThis.sessionStorage;

  const createMemoryStorage = () => {
    const store = new Map();
    return {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(String(k), String(v)),
      removeItem: (k) => store.delete(k),
      clear: () => store.clear(),
    };
  };

  const jsonResp = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    async json() {
      return body;
    },
  });

  const flushMicrotasks = async (rounds = 10) => {
    for (let i = 0; i < rounds; i++) {
      await new Promise((r) => queueMicrotask(r));
    }
  };

  try {
    for (const lng of ["en", "el"]) {
      await withStubDom(async (dom) => {
        clearApiCache();
        const memStorage = createMemoryStorage();
        dom.stubWindow.localStorage = memStorage;
        dom.stubWindow.sessionStorage = createMemoryStorage();
        dom.stubWindow.navigator = { standalone: false, userAgent: "" };
        globalThis.localStorage = dom.stubWindow.localStorage;
        globalThis.sessionStorage = dom.stubWindow.sessionStorage;
        const openedUrls = [];
        dom.stubWindow.open = (url) => {
          openedUrls.push(url);
          return { opener: {} };
        };

        let escalateAttempts = 0;
        let claimDeferred = createDeferred();
        const authUser = { id: 1, username: "alex", role: "viewer", locale: lng };

        globalThis.fetch = async (url, init) => {
          if (url.endsWith("/auth/me")) {
            return jsonResp(authUser, 200);
          }
          if (url.endsWith("/chat/escalation-preview")) {
            return jsonResp({ session_count: 0, active_stream: null }, 200);
          }
          if (url.endsWith("/chat/escalate")) {
            escalateAttempts += 1;
            if (escalateAttempts === 1) {
              return jsonResp({ detail: "Session no longer valid" }, 401);
            }
            const parsed = JSON.parse(init?.body ?? "{}");
            return jsonResp(
              { ok: true, message: `Sent: ${parsed.summary}`, conversation_id: 42 },
              200,
            );
          }
          if (url.endsWith("/auth/pin")) {
            return jsonResp({ auth_url: "https://app.plex.tv/auth#report-pin" }, 200);
          }
          if (url.endsWith("/auth/claim")) {
            return claimDeferred.promise;
          }
          return jsonResp({}, 200);
        };

        await i18n.changeLanguage(lng);

        const submittedResults = [];
        const container = dom.stubDocument.createElement("div");
        const root = createRoot(container);

        await act(async () => {
          root.render(
            React.createElement(
              I18nextProvider,
              { i18n },
              React.createElement(
                MemoryRouter,
                { initialEntries: ["/"] },
                React.createElement(
                  AuthProvider,
                  null,
                  React.createElement(SessionExpiredBanner),
                  React.createElement(ReportIssueSheet, {
                    open: true,
                    onClose: () => {},
                    onSubmitted: (res) => submittedResults.push(res),
                    username: "alex",
                    ownerName: "Owner",
                    conversationId: 42,
                    initialSummary: "",
                  }),
                ),
              ),
            ),
          );
          await flushMicrotasks();
        });

        const getTextarea = () =>
          findAll(dom.stubDocument.body, (n) => n.tagName === "TEXTAREA")[0];
        const getAlert = () =>
          findAll(dom.stubDocument.body, (n) => n.getAttribute("role") === "alert")[0];
        const getSubmitButton = () =>
          findAll(dom.stubDocument.body, (n) => n.tagName === "BUTTON").find((b) =>
            b.textContent.includes(i18n.t("triage.reportSendBtn", { owner: "Owner", lng })),
          );

        const draftText = "Buffering every 15s on Apple TV 4K";
        await act(async () => {
          getReactProps(getTextarea()).onChange({ target: { value: draftText } });
        });

        // Submit -> HTTP 401 -> localized expired-session alert + inline Sign in button + draft preserved
        await act(async () => {
          getReactProps(getSubmitButton()).onClick();
          await flushMicrotasks();
        });

        const alertEl = getAlert();
        assert.ok(alertEl, "Expected role=alert error banner after 401");
        assert.ok(
          alertEl.textContent.includes(i18n.t("chat.errors.unauthorized", { lng })),
          `Expected localized unauthorized text in ${lng}`,
        );
        assert.ok(
          !alertEl.textContent.includes("Session no longer valid"),
          "Must never render raw English backend 401 detail",
        );
        assert.equal(
          getReactProps(getTextarea()).value,
          draftText,
          "Draft text must be preserved after 401 failure",
        );

        const signInBtn = findAll(
          alertEl,
          (n) => n.tagName === "BUTTON" && n.textContent.includes(i18n.t("chat.errors.signIn", { lng })),
        )[0];
        assert.ok(signInBtn, `Expected inline Sign in button inside role=alert in ${lng}`);

        // Click inline Sign in -> triggers in-place Plex PIN flow
        await act(async () => {
          getReactProps(signInBtn).onClick();
          await flushMicrotasks();
        });
        assert.deepEqual(openedUrls, ["https://app.plex.tv/auth#report-pin"]);

        // Complete Plex claim -> session restored -> Sign in hides, copy switches to unauthorized_restored
        await act(async () => {
          claimDeferred.resolve(jsonResp(authUser, 200));
          await flushMicrotasks(14);
        });

        const restoredAlert = getAlert();
        assert.ok(
          restoredAlert.textContent.includes(i18n.t("chat.errors.unauthorized_restored", { lng })),
          `Expected localized restored text in ${lng}`,
        );
        assert.equal(
          findAll(
            restoredAlert,
            (n) => n.tagName === "BUTTON" && n.textContent.includes(i18n.t("chat.errors.signIn", { lng })),
          ).length,
          0,
          "Inline Sign in button must hide once session is restored",
        );
        assert.equal(
          getReactProps(getTextarea()).value,
          draftText,
          "Draft text must still be intact after re-authentication",
        );

        // Resubmit succeeds with preserved draft
        await act(async () => {
          getReactProps(getSubmitButton()).onClick();
          await flushMicrotasks();
        });
        assert.equal(escalateAttempts, 2);
        assert.equal(submittedResults.length, 1);
        assert.equal(submittedResults[0].ok, true);
        assert.equal(submittedResults[0].message, `Sent: ${draftText}`);

        await act(async () => {
          root.unmount();
        });
        if (lng !== "en") {
          await i18n.changeLanguage("en");
        }
      });
    }
  } finally {
    globalThis.fetch = origFetch;
    globalThis.localStorage = origLocalStorage;
    globalThis.sessionStorage = origSessionStorage;
  }
});
