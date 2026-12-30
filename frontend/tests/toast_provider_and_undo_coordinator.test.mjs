import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

function readSrc(relPath) {
  return fs.readFileSync(path.join(frontendDir, "src", relPath), "utf8");
}

let server;

test.before(async () => {
  server = await createServer({
    root: frontendDir,
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: "custom",
    logLevel: "error",
  });
});

test.after(async () => {
  if (server) {
    await server.close();
  }
});

class StubNode {
  constructor(tagName) {
    this.tagName = String(tagName || "DIV").toUpperCase();
    this.nodeType = 1;
    this.children = [];
    this.childNodes = this.children;
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {
      setProperty() {},
    };
    this.className = "";
    this._textContent = "";
    this.ownerDocument = null;
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent ?? "").join("");
  }

  set textContent(val) {
    this._textContent = String(val ?? "");
    this.children.length = 0;
  }

  appendChild(child) {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    this.children.push(child);
    return child;
  }

  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    const idx = this.children.indexOf(ref);
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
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

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  querySelectorAll(selector) {
    const results = [];
    const visit = (node) => {
      if (!node || !node.children) return;
      for (const child of node.children) {
        if (child.nodeType === 1) {
          if (
            selector === '[data-toast-region="true"]' &&
            child.getAttribute("data-toast-region") === "true"
          ) {
            results.push(child);
          } else if (selector === "button" && child.tagName === "BUTTON") {
            results.push(child);
          }
          visit(child);
        }
      }
    };
    visit(this);
    return results;
  }
}

class StubTextNode {
  constructor(text) {
    this.nodeType = 3;
    this.nodeValue = String(text ?? "");
    this.parentNode = null;
    this.ownerDocument = null;
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(v) {
    this.nodeValue = String(v ?? "");
  }
}

async function withStubDom(fn) {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;

  const windowListeners = new Map();
  const stubDocument = {
    nodeType: 9,
    body: null,
    activeElement: null,
    createElement(tag) {
      const el = new StubNode(tag);
      el.ownerDocument = stubDocument;
      return el;
    },
    createElementNS(_ns, tag) {
      const el = new StubNode(tag);
      el.ownerDocument = stubDocument;
      return el;
    },
    createTextNode(text) {
      const node = new StubTextNode(text);
      node.ownerDocument = stubDocument;
      return node;
    },
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll(selector) {
      return stubDocument.body.querySelectorAll(selector);
    },
  };
  stubDocument.body = new StubNode("BODY");
  stubDocument.body.ownerDocument = stubDocument;

  const stubWindow = {
    document: stubDocument,
    HTMLElement: StubNode,
    HTMLIFrameElement: StubNode,
    Node: StubNode,
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    addEventListener(type, listener) {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      windowListeners.get(type)?.delete(listener);
    },
    dispatchEvent(event) {
      for (const listener of [...(windowListeners.get(event.type) ?? [])]) {
        listener(event);
      }
      return true;
    },
  };
  stubDocument.defaultView = stubWindow;

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = stubWindow;
  globalThis.document = stubDocument;
  globalThis.HTMLElement = StubNode;
  globalThis.HTMLIFrameElement = StubNode;

  try {
    return await fn({ stubWindow, stubDocument });
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevHTMLElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevHTMLElement;
    if (prevHTMLIFrameElement === undefined) delete globalThis.HTMLIFrameElement;
    else globalThis.HTMLIFrameElement = prevHTMLIFrameElement;
    if (prevActEnv === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
}

async function withFakeClock(fn) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realDateNow = Date.now;

  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map();

  Date.now = () => now;
  globalThis.setTimeout = (cb, delay = 0) => {
    const id = nextId++;
    timers.set(id, { cb, at: now + Math.max(0, Number(delay) || 0) });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    timers.delete(id);
  };

  const advance = (ms) => {
    const target = now + ms;
    while (true) {
      let earliestId = null;
      let earliestAt = Infinity;
      for (const [id, entry] of timers.entries()) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId);
      timers.delete(earliestId);
      now = entry.at;
      entry.cb();
    }
    now = target;
  };

  try {
    return await fn({ advance, now: () => now });
  } finally {
    Date.now = realDateNow;
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
}

test("only ToastProvider mounts a Toast portal; every page that shows toasts uses useToast()", () => {
  const providerSrc = readSrc("components/ToastProvider.tsx");
  assert.match(providerSrc, /<ToastHost\s+toast=\{state\.active\}/);
  assert.match(readSrc("components/ToastHost.tsx"), /<LazyToastSlot\s+chunk=\{LazyToast\}\s+toast=\{toast\}>/);
  assert.match(providerSrc, /export function useToast\(\)/);
  assert.match(providerSrc, /showDiagnostics = auth\?\.user\?\.role === "admin"/);

  for (const rel of [
    "components/Layout.tsx",
    "pages/Chat.tsx",
    "pages/Requests.tsx",
    "pages/Subtitles.tsx",
    "pages/Admin.tsx",
    "pages/guides/InteractiveGuideViewer.tsx",
  ]) {
    const src = readSrc(rel);
    assert.match(src, /useToast\(/, `${rel} must consume useToast()`);
    assert.doesNotMatch(src, /<LazyToast\b/, `${rel} must not mount a local LazyToast portal`);
    assert.doesNotMatch(src, /<LazyToastSlot\b/, `${rel} must not mount a local LazyToastSlot portal`);
    assert.doesNotMatch(src, /<Toast\b/, `${rel} must not mount a local Toast component`);
  }
});

test("ToastProvider mounts a single [data-toast-region='true'] portal and coordinates concurrent toasts without overwriting Undo or persistent errors", async () => {
  const { ToastProvider, useToast } = await server.ssrLoadModule("./src/components/ToastProvider.tsx");
  const { LiveAnnouncerProvider } = await server.ssrLoadModule("./src/components/LiveAnnouncer.tsx");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  await withStubDom(async ({ stubDocument }) => {
    const container = stubDocument.createElement("div");
    stubDocument.body.appendChild(container);
    const root = createRoot(container);

    let toastApi = null;
    function Harness() {
      toastApi = useToast();
      return null;
    }

    await act(async () => {
      root.render(
        React.createElement(
          LiveAnnouncerProvider,
          null,
          React.createElement(ToastProvider, null, React.createElement(Harness)),
        ),
      );
    });

    // No Toast portal mounted before first toast (lazy-loaded).
    assert.equal(stubDocument.querySelectorAll('[data-toast-region="true"]').length, 0);

    // Emit an Undo toast followed immediately by lower-priority notices from Layout and Chat.
    await act(async () => {
      toastApi.showToast({
        id: "undo-1",
        type: "info",
        title: "Removed from Watchlist",
        message: "Dune",
        durationMs: 10_000,
        undoLabel: "Undo",
        onUndo: () => {},
      });
      await Promise.resolve();
    });
    // Allow React.lazy(() => import("./Toast")) to resolve (cold Vite SSR transform can take >20ms).
    for (let i = 0; i < 50; i += 1) {
      if (stubDocument.querySelectorAll('[data-toast-region="true"]').length > 0) break;
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    }

    await act(async () => {
      toastApi.showToast({
        id: "layout-report",
        type: "success",
        title: "Report sent",
        message: "Owner notified",
      });
      toastApi.showToast({
        id: "chat-status",
        type: "info",
        title: "Chat notice",
        message: "Background update",
      });
    });

    const regions = stubDocument.querySelectorAll('[data-toast-region="true"]');
    assert.equal(regions.length, 1, "Only one [data-toast-region='true'] portal may mount");
    assert.match(
      regions[0].textContent,
      /Removed from Watchlist/,
      "Active Undo toast must not be silently overwritten by lower-priority notices",
    );

    // Argument-less dismissToast() must NOT swallow an active Undo toast.
    await act(async () => {
      toastApi.dismissToast();
    });
    assert.match(
      stubDocument.querySelectorAll('[data-toast-region="true"]')[0].textContent,
      /Removed from Watchlist/,
      "Argument-less dismissToast() must preserve active Undo toast",
    );

    // Dismissing the Undo toast by id promotes the first queued notice cleanly.
    await act(async () => {
      toastApi.dismissToast("undo-1");
    });
    assert.match(
      stubDocument.querySelectorAll('[data-toast-region="true"]')[0].textContent,
      /Report sent/,
      "Queued Layout report toast must promote after Undo toast closes",
    );

    // Dismissing the Layout toast promotes the Chat notice.
    await act(async () => {
      toastApi.dismissToast("layout-report");
    });
    assert.match(
      stubDocument.querySelectorAll('[data-toast-region="true"]')[0].textContent,
      /Chat notice/,
      "Queued Chat toast must promote next in order",
    );

    await act(async () => {
      root.unmount();
    });
  });
});

test("scoped useUndoableDelete preserves the full 10s window across tab switches (unmount/remount), supports post-unmount Undo and error toasts, and flushes once on pagehide", async () => {
  const { ToastProvider, useToast, useUndoCoordinator } = await server.ssrLoadModule(
    "./src/components/ToastProvider.tsx",
  );
  const { LiveAnnouncerProvider } = await server.ssrLoadModule("./src/components/LiveAnnouncer.tsx");
  const { useUndoableDelete } = await server.ssrLoadModule("./src/hooks/useUndoableDelete.ts");
  const { UNDO_DELETE_DURATION_MS } = await server.ssrLoadModule("./src/utils/undo.ts");
  const { createRoot } = await import("react-dom/client");
  const { act } = React;

  await withStubDom(async ({ stubDocument, stubWindow }) => {
    await withFakeClock(async (clock) => {
      const container = stubDocument.createElement("div");
      stubDocument.body.appendChild(container);
      const root = createRoot(container);

      const commits = [];
      let shouldFailCommit = false;
      let requestsApi = null;
      let toastApi = null;
      let coordinator = null;
      let initialCoordinatorBeforeMount = "unset";

      function RootSpy() {
        toastApi = useToast();
        coordinator = useUndoCoordinator();
        if (initialCoordinatorBeforeMount === "unset") {
          initialCoordinatorBeforeMount = coordinator;
        }
        return null;
      }

      function FakeRequestsPage() {
        const { showToast, dismissToast } = useToast();
        requestsApi = useUndoableDelete({
          scope: "watchlist",
          durationMs: UNDO_DELETE_DURATION_MS,
          commit: async (payload, options) => {
            commits.push({ payload, options });
            if (shouldFailCommit) {
              throw new Error("boom");
            }
          },
          onUndo: (payload) => {
            dismissToast(payload.toastId);
          },
          onFlush: (toastId) => {
            dismissToast(toastId);
          },
          onCommitError: (payload) => {
            showToast({
              id: `err-${payload.ratingKey}`,
              type: "error",
              title: "Remove failed",
              message: payload.title,
            });
          },
        });
        return null;
      }

      function Shell({ tab }) {
        return React.createElement(
          LiveAnnouncerProvider,
          null,
          React.createElement(
            ToastProvider,
            null,
            React.createElement(RootSpy),
            tab === "requests" ? React.createElement(FakeRequestsPage) : null,
          ),
        );
      }

      await act(async () => {
        root.render(React.createElement(Shell, { tab: "requests" }));
      });
      assert.equal(
        initialCoordinatorBeforeMount,
        null,
        "ToastProvider must not eagerly instantiate UndoCoordinator before a scoped caller mounts",
      );

      // 1. Delete item on RequestsPage, then immediately switch to Subtitles tab (unmounting RequestsPage).
      await act(async () => {
        const toastId = "wl-undo-1";
        requestsApi.schedule("rk-1", { ratingKey: "rk-1", title: "Dune", toastId }, toastId);
        toastApi.showToast({
          id: toastId,
          type: "info",
          title: "Removed from Watchlist",
          message: "Dune",
          durationMs: UNDO_DELETE_DURATION_MS,
          undoLabel: "Undo",
          onUndo: () => requestsApi.undo("rk-1"),
        });
      });

      await act(async () => {
        root.render(React.createElement(Shell, { tab: "subtitles" }));
      });

      // Advance 6 seconds while RequestsPage is unmounted: must NOT have committed yet!
      await act(async () => {
        clock.advance(6_000);
        await Promise.resolve();
      });
      assert.equal(commits.length, 0, "Pending watchlist delete must survive tab switch for full 10s");
      assert.equal(coordinator.hasPending("watchlist"), true);
      assert.equal(coordinator.isHidden("watchlist", "rk-1"), true);

      // Undo while still on Subtitles tab cancels the pending commit and restores the item.
      await act(async () => {
        assert.equal(coordinator.undo("watchlist", "rk-1"), true);
      });
      assert.equal(commits.length, 0, "Undo after tab switch must cancel the pending commit");
      assert.equal(coordinator.isHidden("watchlist", "rk-1"), false);

      // Remount RequestsPage: rk-1 is restored (not hidden).
      await act(async () => {
        root.render(React.createElement(Shell, { tab: "requests" }));
      });
      assert.equal(requestsApi.hiddenKeys.has("rk-1"), false);

      // 2. Commit error after unmount still shows error toast via ToastProvider.
      shouldFailCommit = true;
      await act(async () => {
        const toastId = "wl-undo-2";
        requestsApi.schedule("rk-2", { ratingKey: "rk-2", title: "Arrival", toastId }, toastId);
        toastApi.showToast({
          id: toastId,
          type: "info",
          title: "Removed from Watchlist",
          message: "Arrival",
          durationMs: UNDO_DELETE_DURATION_MS,
          undoLabel: "Undo",
          onUndo: () => requestsApi.undo("rk-2"),
        });
      });
      await act(async () => {
        root.render(React.createElement(Shell, { tab: "subtitles" }));
      });
      await act(async () => {
        clock.advance(UNDO_DELETE_DURATION_MS);
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.equal(commits.length, 1);
      assert.deepEqual(commits[0].options, { keepalive: false });
      assert.equal(coordinator.isHidden("watchlist", "rk-2"), false);

      // 3. pagehide flushes pending deletes with keepalive: true exactly once.
      shouldFailCommit = false;
      commits.length = 0;
      await act(async () => {
        root.render(React.createElement(Shell, { tab: "requests" }));
      });
      await act(async () => {
        requestsApi.schedule("rk-3", { ratingKey: "rk-3", title: "Interstellar", toastId: "wl-undo-3" }, "wl-undo-3");
      });
      await act(async () => {
        stubWindow.dispatchEvent({ type: "pagehide" });
        await Promise.resolve();
      });
      assert.equal(commits.length, 1);
      assert.deepEqual(commits[0].options, { keepalive: true });

      await act(async () => {
        root.unmount();
      });
    });
  });
});

test("UndoCoordinator flushAll flushes all pending scopes immediately on sign-out without double-committing", async () => {
  const { UndoCoordinator } = await server.ssrLoadModule("./src/utils/undoCoordinator.ts");
  const coordinator = new UndoCoordinator();

  const commits = [];
  coordinator.schedule("watchlist", "rk-1", { id: "rk-1" }, "t-1", 10_000, {
    commit: (payload, options) => {
      commits.push({ scope: "watchlist", payload, options });
    },
  });
  coordinator.schedule("conversation", 42, { id: 42 }, "t-2", 10_000, {
    commit: (payload, options) => {
      commits.push({ scope: "conversation", payload, options });
    },
  });

  assert.equal(coordinator.hasPending("watchlist"), true);
  assert.equal(coordinator.hasPending("conversation"), true);

  assert.equal(coordinator.flushAll({ keepalive: false }), true);
  assert.equal(coordinator.flushAll({ keepalive: false }), false);
  await Promise.resolve();

  assert.equal(commits.length, 2);
  assert.deepEqual(commits[0], {
    scope: "watchlist",
    payload: { id: "rk-1" },
    options: { keepalive: false },
  });
  assert.deepEqual(commits[1], {
    scope: "conversation",
    payload: { id: 42 },
    options: { keepalive: false },
  });
});

test("UndoCoordinator.setToastPaused pauses only matching toastId and resumes with remaining duration", async () => {
  const { UndoCoordinator } = await server.ssrLoadModule("./src/utils/undoCoordinator.ts");
  await withFakeClock(async (clock) => {
    const coordinator = new UndoCoordinator();
    const commits = [];

    coordinator.schedule("watchlist", "rk-1", { id: "rk-1" }, "toast-wl-1", 10_000, {
      commit: (payload, options) => {
        commits.push({ payload, options });
      },
    });

    // Advance 6s (4s remaining).
    clock.advance(6_000);
    assert.equal(commits.length, 0);

    // Pausing an unrelated toastId must not pause toast-wl-1; pausing toast-wl-1 must suspend it.
    coordinator.setToastPaused(true, "other-toast");
    coordinator.setToastPaused(true, "toast-wl-1");

    // Advance 15s while paused -> still 0 commits.
    clock.advance(15_000);
    await Promise.resolve();
    assert.equal(commits.length, 0, "Paused Undo timer must not commit while hovered/focused/dragged");
    assert.equal(coordinator.hasPending("watchlist"), true);

    // Resume -> remaining ~4s should elapse before commit.
    coordinator.setToastPaused(false, "toast-wl-1");
    clock.advance(3_500);
    await Promise.resolve();
    assert.equal(commits.length, 0, "Resumed Undo timer must preserve remaining 4s window");

    clock.advance(600);
    await Promise.resolve();
    assert.equal(commits.length, 1, "Resumed Undo timer must commit once remaining window expires");
    assert.deepEqual(commits[0], {
      payload: { id: "rk-1" },
      options: { keepalive: false },
    });
  });
});

