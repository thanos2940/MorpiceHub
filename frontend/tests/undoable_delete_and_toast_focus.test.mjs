import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, "../src");

function readSrc(relPath) {
  return fs.readFileSync(path.join(SRC, relPath), "utf8");
}

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

test.after(async () => {
  await server.close();
});

/**
 * Minimal synchronous React 18 test harness using react-dom/client with a
 * lightweight stub DOM so hooks (useEffect, timers, pagehide, keydown) run
 * identically to a browser without pulling in jsdom.
 */
function createStubDom() {
  const windowListeners = new Map();
  const rootEl = { id: "root", inert: false };
  const mainEl = { id: "main-content", focused: false, focus() { this.focused = true; } };
  let activeElement = null;
  let toastRegions = [];

  class StubNode {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.nodeType = 1;
      this.children = [];
      this.parentNode = null;
      this.isConnected = true;
      this.focused = false;
      this.attributes = new Map();
      this.style = {};
      this._textContent = "";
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
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this.children
        .map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent ?? ""))
        .join("");
    }
    set textContent(val) {
      this.children = [];
      this._textContent = String(val ?? "");
    }
    insertBefore(child, ref) {
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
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
      this.focused = true;
      activeElement = this;
    }
    getClientRects() {
      return [{ width: 40, height: 40 }];
    }
    querySelectorAll() {
      return this.children.filter((c) => c.tagName === "BUTTON");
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

  const stubBody = new StubNode("body");
  const stubDocument = {
    nodeType: 9,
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
      return { nodeType: 3, nodeValue: String(text) };
    },
    getElementById(id) {
      if (id === "root") return rootEl;
      if (id === "main-content") return mainEl;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '[data-toast-region="true"]') return toastRegions;
      return [];
    },
    get activeElement() {
      return activeElement;
    },
    set activeElement(val) {
      activeElement = val;
    },
    body: stubBody,
    defaultView: stubWindow,
    addEventListener() {},
    removeEventListener() {},
  };
  stubBody.ownerDocument = stubDocument;

  return {
    StubNode,
    rootEl,
    mainEl,
    stubWindow,
    stubDocument,
    setToastRegions(regions) {
      toastRegions = regions;
    },
    setActiveElement(el) {
      activeElement = el;
    },
    getActiveElement() {
      return activeElement;
    },
  };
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

function withFakeClock(fn) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realDateNow = Date.now;
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map();

  globalThis.setTimeout = (cb, ms = 0, ...args) => {
    const id = nextId++;
    const delayMs = Math.max(0, Number(ms) || 0);
    timers.set(id, { id, cb, args, dueAt: now + delayMs });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };
  Date.now = () => now;

  const clock = {
    advance(ms) {
      const target = now + Math.max(0, ms);
      while (true) {
        let nextTimer = null;
        for (const timer of timers.values()) {
          if (timer.dueAt <= target && (!nextTimer || timer.dueAt < nextTimer.dueAt || (timer.dueAt === nextTimer.dueAt && timer.id < nextTimer.id))) {
            nextTimer = timer;
          }
        }
        if (!nextTimer) break;
        timers.delete(nextTimer.id);
        now = nextTimer.dueAt;
        nextTimer.cb(...nextTimer.args);
      }
      now = target;
    },
  };

  return Promise.resolve()
    .then(() => fn(clock))
    .finally(() => {
      timers.clear();
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      Date.now = realDateNow;
    });
}

test("useUndoableDelete commits independently of Toast, tracks in-flight keys, flushes once on pagehide, and syncs pause only for matching toastId", async () => {
  const { useUndoableDelete } = await server.ssrLoadModule("./src/hooks/useUndoableDelete.ts");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  await withStubDom(async (dom) => {
    await withFakeClock(async (clock) => {
      const container = dom.stubDocument.createElement("div");
      const root = createRoot(container);

      const commits = [];
      const undos = [];
      const errors = [];
      const flushes = [];
      let commitImpl = async (payload, options) => {
        commits.push({ payload, options });
      };

      let hookApi = null;
      function Harness({ active = true, durationMs = 60 }) {
        hookApi = useUndoableDelete({
          durationMs,
          active,
          commit: (payload, options) => commitImpl(payload, options),
          onUndo: (payload) => undos.push(payload),
          onCommitError: (payload, err) => errors.push({ payload, err }),
          onFlush: (toastId) => flushes.push(toastId),
        });
        return null;
      }

      await act(async () => {
        root.render(React.createElement(Harness, { active: true, durationMs: 60 }));
      });

      // 1. Independent timer commits even if no toast onClose is called (e.g. competing toast replaced it).
      await act(async () => {
        hookApi.schedule("rk-1", { id: "rk-1" }, "toast-1");
      });
      assert.equal(hookApi.isHidden("rk-1"), true);
      assert.equal(hookApi.hiddenKeys.has("rk-1"), true);

      // Unrelated toast close must NOT flush rk-1 prematurely.
      await act(async () => {
        assert.equal(hookApi.flushIfToast("other-toast"), false);
      });
      assert.equal(commits.length, 0);

      await act(async () => {
        clock.advance(60);
        await Promise.resolve();
      });
      assert.equal(commits.length, 1);
      assert.deepEqual(commits[0], { payload: { id: "rk-1" }, options: { keepalive: false } });
      assert.deepEqual(flushes, ["toast-1"]);
      assert.equal(hookApi.isHidden("rk-1"), false);

      // 2. Rapid consecutive deletes: A flushes immediately & stays hidden while in-flight, B is pending.
      let resolveA;
      commitImpl = (payload, options) => {
        commits.push({ payload, options });
        if (payload.id === "rk-A") {
          return new Promise((r) => {
            resolveA = r;
          });
        }
        return Promise.resolve();
      };

      await act(async () => {
        hookApi.schedule("rk-A", { id: "rk-A" }, "toast-A");
      });
      await act(async () => {
        hookApi.schedule("rk-B", { id: "rk-B" }, "toast-B");
      });

      assert.equal(hookApi.isHidden("rk-A"), true, "in-flight A must stay hidden");
      assert.equal(hookApi.isInFlight("rk-A"), true, "A must be tracked as in-flight");
      assert.equal(hookApi.isHidden("rk-B"), true, "pending B must be hidden");
      assert.equal(hookApi.isInFlight("rk-B"), false);

      // Pause only while matching toast-B is hovered/focused/dragged.
      await act(async () => {
        clock.advance(20);
        hookApi.setToastPaused(true, "toast-B");
      });
      await act(async () => {
        clock.advance(90);
        await Promise.resolve();
      });
      assert.equal(hookApi.hasPending(), true, "B must remain pending while matching toast-B is paused");

      // Hovering a non-matching toast resumes the timer (simulating competing toast replacing hovered Undo toast).
      await act(async () => {
        hookApi.setToastPaused(true, "competing-toast");
      });

      // Resolve A while B is still pending.
      await act(async () => {
        resolveA();
        await Promise.resolve();
      });
      assert.equal(hookApi.isHidden("rk-A"), false, "A should clear from hidden once commit settles");
      assert.equal(hookApi.isHidden("rk-B"), true, "B must still be hidden");

      // Undo B before timer finishes.
      await act(async () => {
        assert.equal(hookApi.undo("rk-B"), true);
      });
      assert.equal(undos.length, 1);
      assert.deepEqual(undos[0], { id: "rk-B" });
      assert.equal(hookApi.isHidden("rk-B"), false);

      // 2b. Tab deactivation (active: false) flushes pending delete immediately.
      commits.length = 0;
      commitImpl = async (payload, options) => {
        commits.push({ payload, options });
      };
      await act(async () => {
        hookApi.schedule("rk-tab", { id: "rk-tab" }, "toast-tab");
      });
      await act(async () => {
        root.render(React.createElement(Harness, { active: false, durationMs: 60 }));
      });
      assert.equal(commits.length, 1);
      assert.deepEqual(commits[0], { payload: { id: "rk-tab" }, options: { keepalive: false } });
      await act(async () => {
        root.render(React.createElement(Harness, { active: true, durationMs: 60 }));
      });

      // 3. pagehide flushes pending item with keepalive: true exactly once (unmount does NOT double-commit).
      commits.length = 0;
      await act(async () => {
        hookApi.schedule("rk-C", { id: "rk-C" }, "toast-C");
      });
      await act(async () => {
        dom.stubWindow.dispatchEvent({ type: "pagehide" });
      });
      await act(async () => {
        root.unmount();
      });
      await Promise.resolve();

      assert.equal(commits.length, 1, "pagehide + unmount must commit pending item exactly once");
      assert.deepEqual(commits[0], { payload: { id: "rk-C" }, options: { keepalive: true } });
    });
  });
});

test("api.deleteConversation and api.removeWatchlistItem forward keepalive and rawRequest skips AbortController timeout", async () => {
  const { api } = await server.ssrLoadModule("./src/api.ts");
  const prevFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ ok: true, status: "deleted", rating_key: "rk-9" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    await api.deleteConversation(42);
    await api.deleteConversation(42, { keepalive: true });
    await api.removeWatchlistItem("rk-9", "Dune");
    await api.removeWatchlistItem("rk-9", "Dune", { keepalive: true });

    assert.equal(calls.length, 4);
    assert.equal(calls[0].init.keepalive, undefined);
    assert.ok(calls[0].init.signal instanceof AbortSignal, "normal delete should attach AbortSignal timeout");

    assert.equal(calls[1].init.keepalive, true);
    assert.equal(calls[1].init.signal, undefined, "keepalive delete must skip AbortController timeout signal");

    assert.equal(calls[2].init.keepalive, undefined);
    assert.ok(calls[2].init.signal instanceof AbortSignal, "normal watchlist remove should attach AbortSignal timeout");

    assert.equal(calls[3].init.keepalive, true);
    assert.equal(calls[3].init.signal, undefined, "keepalive watchlist remove must skip AbortController timeout signal");
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test("useModalDialog cycles Tab and Shift+Tab into [data-toast-region='true'] controls while keeping #root inert", async () => {
  const { useModalDialog } = await server.ssrLoadModule("./src/hooks/useModalDialog.ts");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  await withStubDom(async (dom) => {
    const container = dom.stubDocument.createElement("div");
    const root = createRoot(container);

    const panel = dom.stubDocument.createElement("div");
    const modalBtn1 = dom.stubDocument.createElement("button");
    const modalBtn2 = dom.stubDocument.createElement("button");
    panel.appendChild(modalBtn1);
    panel.appendChild(modalBtn2);

    const toastRegion = dom.stubDocument.createElement("div");
    const undoBtn = dom.stubDocument.createElement("button");
    const closeBtn = dom.stubDocument.createElement("button");
    toastRegion.appendChild(undoBtn);
    toastRegion.appendChild(closeBtn);
    dom.setToastRegions([toastRegion]);

    const panelRef = { current: panel };

    function ModalHarness({ open }) {
      useModalDialog({ open, onClose: () => {}, panelRef });
      return null;
    }

    await act(async () => {
      root.render(React.createElement(ModalHarness, { open: true }));
    });

    assert.equal(dom.rootEl.inert, true, "#root must remain inert while modal is open");

    const pressTab = (shiftKey = false) => {
      let prevented = false;
      dom.stubWindow.dispatchEvent({
        type: "keydown",
        key: "Tab",
        shiftKey,
        preventDefault() {
          prevented = true;
        },
      });
      return prevented;
    };

    // Start at last modal button -> Tab moves into Toast Undo button -> Close -> wraps to modalBtn1
    dom.setActiveElement(modalBtn2);
    assert.equal(pressTab(false), true);
    assert.equal(dom.getActiveElement(), undoBtn, "Tab from last modal button should focus Toast Undo button");

    assert.equal(pressTab(false), true);
    assert.equal(dom.getActiveElement(), closeBtn, "Tab from Undo button should focus Toast Close button");

    assert.equal(pressTab(false), true);
    assert.equal(dom.getActiveElement(), modalBtn1, "Tab from Toast Close button should wrap to first modal button");

    // Shift+Tab from first modal button -> Toast Close -> Toast Undo -> last modal button
    assert.equal(pressTab(true), true);
    assert.equal(dom.getActiveElement(), closeBtn);

    assert.equal(pressTab(true), true);
    assert.equal(dom.getActiveElement(), undoBtn);

    assert.equal(pressTab(true), true);
    assert.equal(dom.getActiveElement(), modalBtn2);

    assert.equal(dom.rootEl.inert, true, "#root must stay inert throughout toast focus cycle");

    await act(async () => {
      root.unmount();
    });
    assert.equal(dom.rootEl.inert, false, "#root inert must clear on modal close");
  });
});

test("Toast marks notification region with data-toast-region='true' and Pages wire badge filtering + syncChatUrl", async () => {
  const { Toast } = await server.ssrLoadModule("./src/components/Toast.tsx");
  const html = renderToStaticMarkup(
    React.createElement(Toast, {
      toast: {
        id: "t-1",
        type: "info",
        title: "Removed",
        message: "Dune",
        durationMs: 5000,
        undoLabel: "Undo",
        onUndo: () => {},
      },
      onClose: () => {},
    }),
  );
  assert.match(html, /data-toast-region="true"/, "Toast container must carry data-toast-region='true'");

  const reqSrc = readSrc("pages/Requests.tsx");
  assert.match(reqSrc, /const visibleRequests = useMemo/);
  assert.match(reqSrc, /for \(const r of visibleRequests\)/);
  assert.match(reqSrc, /key:\s*"all",[\s\S]{0,80}count:\s*visibleRequests\.length/);
  assert.match(reqSrc, /scope:\s*"watchlist"/);

  const chatSrc = readSrc("pages/Chat.tsx");
  assert.match(chatSrc, /syncChatUrl\(pending\.previousConversationId,\s*\{\s*replace:\s*true\s*\}\)/);
  assert.match(chatSrc, /!hasPendingConversationDeleteRef\.current\(\)/);
  assert.match(chatSrc, /!isConversationHiddenRef\.current\(c\.id\)/);
  assert.match(chatSrc, /scope:\s*"conversation"/);

  const toastProviderSrc = readSrc("components/ToastProvider.tsx");
  assert.match(toastProviderSrc, /onPauseChange=\{handlePauseChange\}/);
  assert.match(toastProviderSrc, /coordinator\.setToastPaused\(paused,\s*toastId\)/);
});

test("shared 10-second undo duration governs default useUndoableDelete timing, Toast, and localized EN/EL hints", async () => {
  const { UNDO_DELETE_DURATION_MS, UNDO_DELETE_DURATION_SECONDS } = await server.ssrLoadModule(
    "./src/utils/undo.ts",
  );
  const { useUndoableDelete } = await server.ssrLoadModule("./src/hooks/useUndoableDelete.ts");
  const { default: i18n, en, el } = await server.ssrLoadModule("./src/i18n.ts");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  assert.equal(UNDO_DELETE_DURATION_MS, 10_000);
  assert.equal(UNDO_DELETE_DURATION_SECONDS, 10);

  // Toast and useUndoableDelete both reference the shared constant module.
  const toastSrc = readSrc("components/Toast.tsx");
  const hookSrc = readSrc("hooks/useUndoableDelete.ts");
  assert.match(toastSrc, /import \{ UNDO_DELETE_DURATION_MS \} from "\.\.\/utils\/undo"/);
  assert.match(hookSrc, /import \{ UNDO_DELETE_DURATION_MS \} from "\.\.\/utils\/undo"/);

  // Chat.tsx keeps Toast lazy-loaded (no eager runtime import of components/Toast).
  const chatSrc = readSrc("pages/Chat.tsx");
  assert.doesNotMatch(chatSrc, /^import\s+\{[^}]*\}\s+from\s+["']\.\.\/components\/Toast["']/m);

  // Default useUndoableDelete timing: does not commit at 5s, undoable at 6s, commits at 10s.
  await withStubDom(async (dom) => {
    await withFakeClock(async (clock) => {
      const container = dom.stubDocument.createElement("div");
      const root = createRoot(container);

      const commits = [];
      const undos = [];
      const flushes = [];
      let hookApi = null;

      function DefaultDurationHarness() {
        hookApi = useUndoableDelete({
          commit: async (payload, options) => {
            commits.push({ payload, options });
          },
          onUndo: (payload) => undos.push(payload),
          onFlush: (toastId) => flushes.push(toastId),
        });
        return null;
      }

      await act(async () => {
        root.render(React.createElement(DefaultDurationHarness));
      });

      // Scenario 1: Undo at 6 seconds succeeds (still pending past 5 seconds).
      await act(async () => {
        hookApi.schedule("conv-1", { id: "conv-1" }, "toast-conv-1");
      });
      await act(async () => {
        clock.advance(5000);
        await Promise.resolve();
      });
      assert.equal(commits.length, 0, "default delete must NOT commit at 5 seconds");
      assert.equal(hookApi.hasPending(), true, "delete must still be pending at 5 seconds");

      await act(async () => {
        clock.advance(1000);
        await Promise.resolve();
      });
      assert.equal(commits.length, 0, "default delete must NOT commit at 6 seconds");
      await act(async () => {
        assert.equal(hookApi.undo("conv-1"), true, "delete must still be undoable at 6 seconds");
      });
      assert.equal(undos.length, 1);
      assert.equal(commits.length, 0);

      // Scenario 2: Letting the full 10-second window expire commits once at 10,000 ms.
      await act(async () => {
        hookApi.schedule("wl-1", { id: "wl-1" }, "toast-wl-1");
      });
      await act(async () => {
        clock.advance(9999);
        await Promise.resolve();
      });
      assert.equal(commits.length, 0, "default delete must NOT commit before 10 seconds");
      assert.equal(hookApi.hasPending(), true);

      await act(async () => {
        clock.advance(1);
        await Promise.resolve();
      });
      assert.equal(commits.length, 1, "default delete must commit at 10 seconds");
      assert.deepEqual(commits[0], { payload: { id: "wl-1" }, options: { keepalive: false } });
      assert.deepEqual(flushes, ["toast-wl-1"]);

      await act(async () => {
        root.unmount();
      });
    });
  });

  // Localized hints parameterize {{seconds}} and interpolate to 10 in both EN and EL.
  for (const key of ["historyDeleteHint", "historySwipeHint"]) {
    assert.match(en.chat[key], /\{\{seconds\}\}/, `en.chat.${key} must use {{seconds}} placeholder`);
    assert.match(el.chat[key], /\{\{seconds\}\}/, `el.chat.${key} must use {{seconds}} placeholder`);
    assert.doesNotMatch(en.chat[key], /\b5\b/, `en.chat.${key} must not hardcode 5`);
    assert.doesNotMatch(el.chat[key], /\b5\b/, `el.chat.${key} must not hardcode 5`);

    const enText = i18n.t(`chat.${key}`, { lng: "en", seconds: UNDO_DELETE_DURATION_SECONDS });
    const elText = i18n.t(`chat.${key}`, { lng: "el", seconds: UNDO_DELETE_DURATION_SECONDS });
    assert.match(enText, /\b10 seconds\b/);
    assert.match(elText, /\b10 δευτερόλεπτα/);
  }

  // ChatHistorySheet wires UNDO_DELETE_DURATION_SECONDS for both translations and fallbacks.
  const sheetSrc = readSrc("components/ChatHistorySheet.tsx");
  assert.match(sheetSrc, /import \{ UNDO_DELETE_DURATION_SECONDS \} from "\.\.\/utils\/undo"/);
  assert.match(sheetSrc, /seconds:\s*UNDO_DELETE_DURATION_SECONDS/);
  assert.doesNotMatch(sheetSrc, /5 seconds|5 δευτερόλεπτα/);
});

test("Toast Escape dismissal works on standard and action toasts and yields to inert modals unless focus is inside toast region", async () => {
  const { Toast } = await server.ssrLoadModule("./src/components/Toast.tsx");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  await withStubDom(async (dom) => {
    await withFakeClock(async (clock) => {
      const container = dom.stubDocument.createElement("div");
      const root = createRoot(container);

      let closeCount = 0;
      const onClose = () => {
        closeCount += 1;
      };

      const dispatchKey = (key, extra = {}) => {
        let prevented = false;
        dom.stubWindow.dispatchEvent({
          type: "keydown",
          key,
          repeat: false,
          defaultPrevented: false,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          ...extra,
          preventDefault() {
            prevented = true;
            this.defaultPrevented = true;
          },
        });
        return prevented;
      };

      // 1. Standard toast (no onUndo, no action) dismisses on Escape; Ctrl+Z is a no-op.
      await act(async () => {
        root.render(
          React.createElement(Toast, {
            toast: {
              id: "std-1",
              type: "info",
              title: "Saved",
              message: "Preferences updated",
            },
            onClose,
          }),
        );
      });

      assert.equal(dispatchKey("z", { ctrlKey: true }), false, "Ctrl+Z must not fire without onUndo");
      assert.equal(closeCount, 0);

      assert.equal(dispatchKey("Escape"), true, "Escape must dismiss standard toasts");
      assert.equal(closeCount, 1);

      // 2. Actionable toast (item.action, no onUndo) stays persistent by default and dismisses on Escape.
      closeCount = 0;
      await act(async () => {
        root.render(
          React.createElement(Toast, {
            toast: {
              id: "act-1",
              type: "warning",
              title: "Cleanup incomplete",
              message: "Download still active.",
              action: {
                label: "Open Downloads",
                onClick: () => {},
              },
            },
            onClose,
          }),
        );
      });

      await act(async () => {
        clock.advance(60_000);
      });
      assert.equal(closeCount, 0, "Actionable toast with omitted durationMs must not auto-dismiss");

      assert.equal(dispatchKey("Escape"), true, "Escape must dismiss actionable toasts");
      assert.equal(closeCount, 1);

      // 3. When #root is inert (modal open) and focus is outside [data-toast-region='true'],
      // Escape must NOT dismiss the toast so the modal owns Escape.
      closeCount = 0;
      dom.rootEl.inert = true;
      const modalButton = dom.stubDocument.createElement("button");
      dom.setActiveElement(modalButton);
      assert.equal(
        dispatchKey("Escape"),
        false,
        "Toast must ignore Escape when #root is inert and focus is inside the modal",
      );
      assert.equal(closeCount, 0);

      // 4. When #root is inert and focus IS inside [data-toast-region='true'], Escape dismisses the toast.
      const toastRegion = dom.stubDocument.createElement("div");
      const toastActionBtn = dom.stubDocument.createElement("button");
      toastRegion.appendChild(toastActionBtn);
      dom.setToastRegions([toastRegion]);
      dom.setActiveElement(toastActionBtn);
      assert.equal(
        dispatchKey("Escape"),
        true,
        "Toast must handle Escape when #root is inert and focus is inside [data-toast-region='true']",
      );
      assert.equal(closeCount, 1);

      dom.rootEl.inert = false;
      await act(async () => {
        root.unmount();
      });
    });
  });
});

test("formatToastAnnouncement and Toast live announcements include action and undo labels with EN/EL localization and fallback", async () => {
  const { Toast, formatToastAnnouncement } = await server.ssrLoadModule("./src/components/Toast.tsx");
  const { LiveAnnouncerProvider } = await server.ssrLoadModule("./src/components/LiveAnnouncer.tsx");
  const { default: i18n, en, el } = await server.ssrLoadModule("./src/i18n.ts");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  // Bilingual i18n keys exist and interpolate {{label}}.
  assert.equal(en.common.toastActionAvailable, "Action available: {{label}}.");
  assert.equal(el.common.toastActionAvailable, "Διαθέσιμη ενέργεια: {{label}}.");
  assert.equal(
    i18n.t("common.toastActionAvailable", { lng: "en", label: "Open Downloads" }),
    "Action available: Open Downloads.",
  );
  assert.equal(
    i18n.t("common.toastActionAvailable", { lng: "el", label: "Άνοιγμα Λήψεων" }),
    "Διαθέσιμη ενέργεια: Άνοιγμα Λήψεων.",
  );

  // Standard toast without interactive controls remains unchanged.
  assert.equal(
    formatToastAnnouncement({ title: "Saved", message: "Done" }),
    "Saved. Done",
  );

  // Action toast appends English fallback suffix by default and avoids double periods.
  assert.equal(
    formatToastAnnouncement({
      title: "Cleanup incomplete",
      message: "Download still active.",
      action: { label: "Open Downloads", onClick: () => {} },
    }),
    "Cleanup incomplete. Download still active. Action available: Open Downloads.",
  );

  // Undo toast appends undoLabel when onUndo is present, and omits it when onUndo is absent.
  assert.equal(
    formatToastAnnouncement({
      title: "Removed",
      message: "Dune",
      undoLabel: "Undo",
      onUndo: () => {},
    }),
    "Removed. Dune. Action available: Undo.",
  );
  assert.equal(
    formatToastAnnouncement({
      title: "Removed",
      message: "Dune",
      undoLabel: "Undo",
    }),
    "Removed. Dune",
  );

  // Localized suffix (Greek) is respected via callback or preformatted string.
  assert.equal(
    formatToastAnnouncement(
      {
        title: "Αφαιρέθηκε",
        message: "Dune",
        undoLabel: "Αναίρεση",
        onUndo: () => {},
      },
      (label) => i18n.t("common.toastActionAvailable", { lng: "el", label }),
    ),
    "Αφαιρέθηκε. Dune. Διαθέσιμη ενέργεια: Αναίρεση.",
  );

  // LiveAnnouncerProvider receives action.label and undoLabel from mounted Toast without raw keys.
  await withStubDom(async (dom) => {
    const container = dom.stubDocument.createElement("div");
    dom.stubDocument.body.appendChild(container);
    const root = createRoot(container);

    const findByAttr = (node, attr, value) => {
      const out = [];
      if (node.getAttribute?.(attr) === value) out.push(node);
      for (const child of node.children ?? []) {
        out.push(...findByAttr(child, attr, value));
      }
      return out;
    };

    const renderWithAnnouncer = (toast) =>
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(Toast, { toast, onClose: () => {} }),
      );

    const prevLang = i18n.language;
    try {
      await act(async () => {
        await i18n.changeLanguage("en");
      });
      await act(async () => {
        root.render(
          renderWithAnnouncer({
            id: "ann-action",
            type: "warning",
            title: "Cleanup incomplete",
            message: "Download still active.",
            action: { label: "Report issue", onClick: () => {} },
          }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });

      const politeNode = findByAttr(dom.stubDocument.body, "data-live-announcer", "polite")[0];
      assert.ok(politeNode, "Polite live region must be mounted");
      assert.equal(
        politeNode.textContent,
        "Cleanup incomplete. Download still active. Action available: Report issue.",
      );
      assert.doesNotMatch(politeNode.textContent, /common\.toastActionAvailable/);

      await act(async () => {
        await i18n.changeLanguage("el");
      });
      await act(async () => {
        root.render(
          renderWithAnnouncer({
            id: "ann-undo",
            type: "info",
            title: "Αφαιρέθηκε",
            message: "Dune",
            undoLabel: "Αναίρεση",
            onUndo: () => {},
          }),
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      assert.equal(
        politeNode.textContent,
        "Αφαιρέθηκε. Dune. Διαθέσιμη ενέργεια: Αναίρεση.",
      );
      assert.doesNotMatch(politeNode.textContent, /common\.toastActionAvailable/);
    } finally {
      await act(async () => {
        await i18n.changeLanguage(prevLang);
        root.unmount();
      });
    }
  });
});
