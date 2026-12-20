import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

const chatSrc = fs.readFileSync(path.join(frontendDir, "src/pages/Chat.tsx"), "utf8");
const sheetSrc = fs.readFileSync(path.join(frontendDir, "src/components/ReportIssueSheet.tsx"), "utf8");
const cardsSrc = fs.readFileSync(path.join(frontendDir, "src/components/ChatConfirmationCards.tsx"), "utf8");
const apiSrc = fs.readFileSync(path.join(frontendDir, "src/api.ts"), "utf8");
const i18nSrc = fs.readFileSync(path.join(frontendDir, "src/i18n.ts"), "utf8");

test("Chat.tsx header report button opens ReportIssueSheet instead of calling triggerDiscordEscalation", () => {
  assert.match(chatSrc, /const ReportIssueSheet = lazy\(\(\) => import\("\.\.\/components\/ReportIssueSheet"\)\)/);
  assert.match(chatSrc, /onClick=\{openReportSheet\}/);
  assert.doesNotMatch(chatSrc, /onClick=\{\(\) => void triggerDiscordEscalation\(\)\}/);
  assert.match(chatSrc, /<ReportIssueSheet[\s\S]*initialSummary=\{reportInitialSummary\}/);
});

test("ReportIssueSheet uses Sheet, read-only preview, editable textarea, and disables empty submissions", () => {
  assert.match(sheetSrc, /import \{ Sheet \} from "\.\/Sheet"/);
  assert.match(sheetSrc, /api\s*\.\s*escalationPreview\(/);
  assert.match(sheetSrc, /api\.submitEscalation\(trimmedSummary, conversationId\)/);
  assert.match(sheetSrc, /<textarea[\s\S]*value=\{summary\}/);
  assert.match(sheetSrc, /const canSubmit = trimmedSummary\.length > 0 && !submitting;/);
  assert.match(sheetSrc, /disabled=\{!canSubmit\}/);
});

test("api.ts exposes read-only escalationPreview and direct submitEscalation endpoints", () => {
  assert.match(apiSrc, /escalationPreview:\s*\(signal\?: AbortSignal\)/);
  assert.match(apiSrc, /"\/chat\/escalation-preview"/);
  assert.match(apiSrc, /submitEscalation:\s*\(summary: string, conversationId\?: number \| null\)/);
  assert.match(apiSrc, /"\/chat\/escalate"/);
});

test("in-thread contact_owner confirmation card is preserved in ChatConfirmationCards.tsx", () => {
  assert.match(cardsSrc, /if \(confirmation\.kind === "contact_owner"\)/);
  assert.match(cardsSrc, /t\("triage\.discordSendBtn"\)/);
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
// Behavioral tests for ReportIssueSheet draft preservation & lifecycle
// ---------------------------------------------------------------------------
const ReactInternals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;

function depsChanged(prev, next) {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function renderComponent(Component, initialProps) {
  const states = [];
  const effects = [];
  let cursor = 0;
  let idSeq = 0;
  let currentProps = initialProps;
  let elementTree;
  let pendingRerender = false;
  let unmounted = false;

  const scheduleRerender = () => {
    if (unmounted || pendingRerender) return;
    pendingRerender = true;
    queueMicrotask(() => {
      pendingRerender = false;
      if (!unmounted) render();
    });
  };

  const dispatcher = {
    useState(initial) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        const value = typeof next === "function" ? next(states[idx]) : next;
        if (!Object.is(value, states[idx])) {
          states[idx] = value;
          scheduleRerender();
        }
      };
      return [states[idx], setState];
    },
    useRef(initial) {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = { current: initial };
      }
      return states[idx];
    },
    useCallback(fn, deps) {
      const idx = cursor++;
      const prev = states[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        states[idx] = { fn, deps };
      }
      return states[idx].fn;
    },
    useMemo(factory, deps) {
      const idx = cursor++;
      const prev = states[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        states[idx] = { value: factory(), deps };
      }
      return states[idx].value;
    },
    useEffect(create, deps) {
      const idx = cursor++;
      effects.push({ idx, create, deps });
    },
    useId() {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = `:r${idSeq++}:`;
      }
      return states[idx];
    },
    useContext(context) {
      return context?._currentValue;
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot();
    },
  };

  const effectSlots = new Map();

  function render() {
    cursor = 0;
    effects.length = 0;
    const prevDispatcher = ReactInternals.ReactCurrentDispatcher.current;
    ReactInternals.ReactCurrentDispatcher.current = dispatcher;
    try {
      elementTree = Component(currentProps);
    } finally {
      ReactInternals.ReactCurrentDispatcher.current = prevDispatcher;
    }

    for (const eff of effects) {
      const prev = effectSlots.get(eff.idx);
      if (!prev || depsChanged(prev.deps, eff.deps)) {
        if (prev?.cleanup) prev.cleanup();
        const cleanup = eff.create();
        effectSlots.set(eff.idx, {
          deps: eff.deps,
          cleanup: typeof cleanup === "function" ? cleanup : undefined,
        });
      }
    }
  }

  render();

  return {
    get tree() {
      return elementTree;
    },
    rerender(nextProps) {
      currentProps = nextProps;
      render();
    },
    unmount() {
      unmounted = true;
      for (const slot of effectSlots.values()) {
        if (slot.cleanup) slot.cleanup();
      }
      effectSlots.clear();
    },
  };
}

function findElement(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (predicate(node)) return node;
  if (node.props) {
    if (node.props.footer) {
      const foundFooter = findElement(node.props.footer, predicate);
      if (foundFooter) return foundFooter;
    }
    if (node.props.children) {
      return findElement(node.props.children, predicate);
    }
  }
  return null;
}

function collectText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (typeof node === "object" && node.props) {
    return [collectText(node.props.children), collectText(node.props.footer)].filter(Boolean).join(" ");
  }
  return "";
}

const flushMicrotasks = async (rounds = 8) => {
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

describe("ReportIssueSheet behavioral tests", () => {
  let server;
  let ReportIssueSheet;
  let apiMod;
  let origFetch;

  before(async () => {
    origFetch = globalThis.fetch;
    globalThis.window = globalThis;
    globalThis.document = globalThis.document ?? {
      hidden: false,
      visibilityState: "visible",
      documentElement: { lang: "en" },
      addEventListener() {},
      removeEventListener() {},
    };
    server = await createServer({
      root: frontendDir,
      server: { middlewareMode: true, hmr: false },
      appType: "custom",
      logLevel: "error",
    });
    apiMod = await server.ssrLoadModule("./src/api.ts");
    const sheetMod = await server.ssrLoadModule("./src/components/ReportIssueSheet.tsx");
    ReportIssueSheet = sheetMod.default;
  });

  beforeEach(() => {
    apiMod.clearApiCache();
  });

  after(async () => {
    globalThis.fetch = origFetch;
    await server?.close();
  });

  const baseProps = (overrides = {}) => ({
    open: true,
    onClose: () => {},
    onSubmitted: () => {},
    username: "alex",
    ownerName: "Thanos",
    discordConfigured: true,
    conversationId: 12,
    initialSummary: "Initial summary",
    fallbackSession: {
      session_key: "s1",
      title: "Dune: Part Two",
      player: "Apple TV",
      state: "playing",
      is_transcoding: false,
    },
    ...overrides,
  });

  it("preserves typed summary and avoids re-fetching preview when fallbackSession or initialSummary updates while open", async () => {
    let previewCalls = 0;
    globalThis.fetch = async (url) => {
      if (url.endsWith("/chat/escalation-preview")) {
        previewCalls += 1;
        return jsonResponse({
          session_count: 1,
          active_stream: { title: "Dune: Part Two", player: "Apple TV" },
        });
      }
      return jsonResponse({ ok: true });
    };

    const view = renderComponent(ReportIssueSheet, baseProps());
    await flushMicrotasks();

    assert.equal(previewCalls, 1, "opening the sheet should fetch escalation preview once");
    let textarea = findElement(view.tree, (el) => el.type === "textarea");
    assert.ok(textarea, "ReportIssueSheet must render a textarea");
    assert.equal(textarea.props.value, "Initial summary");

    // User types a detailed issue draft
    textarea.props.onChange({ target: { value: "Playback buffers every 30 seconds in 4K" } });
    await flushMicrotasks();

    textarea = findElement(view.tree, (el) => el.type === "textarea");
    assert.equal(textarea.props.value, "Playback buffers every 30 seconds in 4K");

    // Simulate 12-second background telemetry poll replacing activeSession with a new object reference
    view.rerender(
      baseProps({
        initialSummary: "Different summary prop",
        fallbackSession: {
          session_key: "s1",
          title: "Dune: Part Two",
          player: "Apple TV",
          state: "buffering",
          is_transcoding: true,
        },
      }),
    );
    await flushMicrotasks();

    textarea = findElement(view.tree, (el) => el.type === "textarea");
    assert.equal(
      textarea.props.value,
      "Playback buffers every 30 seconds in 4K",
      "typed draft must remain intact across fallbackSession and initialSummary updates while open",
    );
    assert.equal(
      previewCalls,
      1,
      "fallbackSession updates while open must not re-fetch escalation preview",
    );

    view.unmount();
  });

  it("reads the latest fallbackSessionRef in the preview catch fallback without clearing user input", async () => {
    let resolvePreview;
    globalThis.fetch = (url) => {
      if (url.endsWith("/chat/escalation-preview")) {
        return new Promise((resolve) => {
          resolvePreview = resolve;
        });
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    };

    const view = renderComponent(
      ReportIssueSheet,
      baseProps({
        initialSummary: "",
        fallbackSession: {
          session_key: "s1",
          title: "Old Movie",
          player: "Chrome",
          state: "playing",
          is_transcoding: false,
        },
      }),
    );
    await flushMicrotasks();

    // User types while escalationPreview is still in flight
    let textarea = findElement(view.tree, (el) => el.type === "textarea");
    textarea.props.onChange({ target: { value: "Audio is out of sync" } });
    await flushMicrotasks();

    // Background telemetry updates fallbackSession before escalationPreview fails
    view.rerender(
      baseProps({
        initialSummary: "",
        fallbackSession: {
          session_key: "s2",
          title: "Updated Show",
          player: "Shield TV",
          state: "playing",
          is_transcoding: false,
        },
      }),
    );
    await flushMicrotasks();

    // Now fail escalationPreview
    resolvePreview(jsonResponse({ detail: "upstream down" }, 502));
    await flushMicrotasks();

    textarea = findElement(view.tree, (el) => el.type === "textarea");
    assert.equal(
      textarea.props.value,
      "Audio is out of sync",
      "preview failure fallback must not wipe user input",
    );
    const text = collectText(view.tree);
    assert.match(
      text,
      /Updated Show · Shield TV/,
      "preview failure fallback must use the latest fallbackSessionRef value",
    );

    view.unmount();
  });

  it("aborts in-flight preview on close and resets summary to latest initialSummary on reopen", async () => {
    const signals = [];
    const resolvers = [];
    globalThis.fetch = (url, init) => {
      if (url.endsWith("/chat/escalation-preview")) {
        signals.push(init?.signal);
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    };

    const view = renderComponent(ReportIssueSheet, baseProps({ initialSummary: "First draft" }));
    await flushMicrotasks();
    assert.equal(signals.length, 1);
    assert.equal(signals[0]?.aborted, false);

    // User edits draft, then closes the sheet before preview resolves
    let textarea = findElement(view.tree, (el) => el.type === "textarea");
    textarea.props.onChange({ target: { value: "Unsaved edit" } });
    await flushMicrotasks();

    view.rerender(baseProps({ open: false, initialSummary: "First draft" }));
    await flushMicrotasks();
    assert.equal(signals[0]?.aborted, true, "closing sheet must abort in-flight preview request");

    // Reopen with a new initialSummary
    view.rerender(baseProps({ open: true, initialSummary: "Fresh prompt" }));
    await flushMicrotasks();
    assert.equal(signals.length, 2, "reopening sheet must trigger a fresh preview request");

    textarea = findElement(view.tree, (el) => el.type === "textarea");
    assert.equal(
      textarea.props.value,
      "Fresh prompt",
      "reopening sheet must reset summary to the latest initialSummary",
    );

    resolvers[1](jsonResponse({ session_count: 0, active_stream: null }));
    await flushMicrotasks();
    view.unmount();
  });
});
