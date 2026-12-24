import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, "../src");
const readSrc = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: "custom",
});

test.after(async () => {
  await server.close();
});

test("a tab swipe commits past a quarter of the screen or on a flick, and springs back otherwise", async () => {
  const { tabSwipeCommits } = await server.ssrLoadModule("./src/hooks/useTabSwipe.ts");
  const width = 400;
  assert.equal(tabSwipeCommits(-101, 1000, width), true, "slow but past a quarter");
  assert.equal(tabSwipeCommits(99, 1000, width), false, "slow and short of a quarter");
  assert.equal(tabSwipeCommits(-60, 80, width), true, "a quick flick past 40 px");
  assert.equal(tabSwipeCommits(30, 10, width), false, "too short to count as a flick");
});

test("tab swipes leave text fields, swipe rows, opted-out areas and anything outside the pane alone", async () => {
  const { shouldIgnoreTabSwipeStart } = await server.ssrLoadModule("./src/hooks/useTabSwipe.ts");
  class FakeElement {
    constructor(matches, parent = null) {
      this.matches = matches;
      this.parentElement = parent;
    }
    closest() {
      return this.matches ? this : null;
    }
  }
  const previousElement = globalThis.Element;
  const previousHTMLElement = globalThis.HTMLElement;
  globalThis.Element = FakeElement;
  globalThis.HTMLElement = class {};
  try {
    const boundary = new FakeElement(false);
    boundary.contains = (el) => el !== outside;
    const outside = new FakeElement(false);
    const plain = new FakeElement(false, boundary);
    const field = new FakeElement(true, boundary);
    assert.equal(shouldIgnoreTabSwipeStart(plain, boundary), false);
    assert.equal(shouldIgnoreTabSwipeStart(field, boundary), true);
    assert.equal(shouldIgnoreTabSwipeStart(outside, boundary), true);
    assert.equal(shouldIgnoreTabSwipeStart(null, boundary), true);
  } finally {
    globalThis.Element = previousElement;
    globalThis.HTMLElement = previousHTMLElement;
  }

  const hook = readSrc("hooks/useTabSwipe.ts");
  for (const selector of ["input", "textarea", '[data-swipe-row="open"]', "[data-no-tab-swipe]", '[role="slider"]']) {
    assert.ok(hook.includes(selector), `tab swipes must ignore ${selector}`);
  }
  assert.match(hook, /isModalOpen\(\)/, "no tab swipe while a sheet or dialog is open");
  assert.match(hook, /max-width: 1023px/, "tab swipes are for phones and portrait tablets only");
  assert.match(hook, /TAB_SWIPE_EDGE_PX/, "starts at the screen edge belong to the system back gesture");
  assert.match(readSrc("components/SwipeRow.tsx"), /data-swipe-row=\{open \? "open" : "closed"\}/);
  // A closed row keeps swipes to the left (its action) but passes swipes right on.
  assert.match(hook, /\(g\.onRow && dx < 0\)/);
});

test("Layout swipes between the tab roots in tab-bar order and lets the pill follow the finger", () => {
  const layout = readSrc("components/Layout.tsx");
  assert.match(layout, /\[\.\.\.tabs\.map\(\(tab\) => tab\.to\), "\/account"\]/);
  assert.match(layout, /index: swipeRoutes\.indexOf\(location\.pathname\)/);
  assert.match(layout, /ref=\{mobilePillRef\}\s+data-mobile-tab-pill=""/);
  assert.match(layout, /<TabSwipeLeadingContext\.Provider value=\{swipeLeadingRef\}>/);
  assert.match(readSrc("App.tsx"), /<Layout prefetchRoute=\{prefetchTabRoute\}>/);
});

test("swiping right on the chat pulls History out as a left drawer that swipes away", () => {
  const chat = readSrc("pages/Chat.tsx");
  assert.match(chat, /useTabSwipeLeading\(active \? historySwipe : null\)/);
  assert.match(chat, /import \{ Drawer, type DrawerHandle \} from "\.\.\/components\/Drawer";/);
  assert.match(chat, /peeking=\{historyPeeking\}/);

  const sheet = readSrc("components/ChatHistorySheet.tsx");
  assert.match(sheet, /<Drawer\b/);
  assert.doesNotMatch(sheet, /SwipeRow/, "a swipe left in the drawer always closes it");
  assert.match(sheet, /t\("chat\.historySwipeClose"\)/);

  const drawer = readSrc("components/Drawer.tsx");
  assert.match(drawer, /useModalDialog\(\{ open, onClose, panelRef \}\)/);
  assert.match(drawer, /prefersReducedMotion\(\)/);
  assert.match(drawer, /createPortal\(/);
});

test("History and New chat sit in the mobile NavBar so the composer keeps full width", () => {
  const chat = readSrc("pages/Chat.tsx");
  assert.match(chat, /import \{ BarButton, NavBar \} from "\.\.\/components\/NavBar";/);
  assert.match(
    chat,
    /<NavBar[\s\S]*?title=\{t\("chat\.title"\)\}[\s\S]*?scrolled=\{!atTop\}[\s\S]*?leading=\{[\s\S]*?<BarButton[\s\S]*?label=\{t\("chat\.history"\)\}[\s\S]*?onClick=\{openHistory\}[\s\S]*?className="lg:hidden"[\s\S]*?<HistoryIcon/,
    "History BarButton must render in NavBar leading slot and hide at lg+",
  );
  assert.match(
    chat,
    /trailing=\{[\s\S]*?canStartNewChat \? \([\s\S]*?<BarButton[\s\S]*?label=\{t\("chat\.newChat"\)\}[\s\S]*?onClick=\{startNewChat\}[\s\S]*?className="lg:hidden"[\s\S]*?<ComposeIcon/,
    "New chat BarButton must render in NavBar trailing slot when canStartNewChat is true and hide at lg+",
  );
  assert.doesNotMatch(chat, /ComposerSideButton/, "ComposerSideButton should be removed from Chat.tsx");
  assert.match(
    chat,
    /px-4 pt-2 transition-colors duration-\[1600ms\] sm:px-6 lg:px-8/,
    "Active thread composer wrapper must align mobile horizontal padding to px-4 sm:px-6 lg:px-8",
  );
});

test("touch screens pull to refresh instead of reaching for a corner button", () => {
  for (const page of ["pages/Requests.tsx", "pages/Subtitles.tsx", "pages/Admin.tsx"]) {
    const src = readSrc(page);
    assert.match(src, /<PullToRefresh onRefresh=/, `${page} keeps pull to refresh`);
    assert.match(src, /(isTouchDevice\(\)|pullRefreshes) \? undefined : \(/, `${page} hides the refresh button on touch`);
  }
  // Request cards fill the Requests screen, so a sideways swipe on them must
  // stay a tab swipe; each card keeps its visible Cancel button instead.
  assert.doesNotMatch(readSrc("pages/Requests.tsx"), /<SwipeRow/);
});

test("new gesture strings exist in English and Greek", () => {
  const i18n = readSrc("i18n.ts");
  for (const key of ["chipMessageOwner:", "messageOwnerPrompt:", "historySwipeClose:", "historyDeleteHint:"]) {
    const matches = i18n.match(new RegExp(key, "g")) ?? [];
    assert.equal(matches.length, 2, `Expected one EN and one EL entry for ${key}`);
  }
});

function createGestureTestEnv({
  selection = null,
  reducedMotion = false,
  narrow = true,
  touch = true,
  modalOpen = false,
} = {}) {
  const counters = {
    getComputedStyle: 0,
    querySelector: 0,
    scrollWidth: 0,
    clientWidth: 0,
    offsetWidth: 0,
  };

  class FakeEventTarget {
    constructor() {
      this._listeners = new Map();
      this.listenerOptions = [];
    }
    addEventListener(type, fn, options) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
      this.listenerOptions.push({ type, options });
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    listenerCount(type) {
      if (type) return this._listeners.get(type)?.size ?? 0;
      let total = 0;
      for (const set of this._listeners.values()) total += set.size;
      return total;
    }
    dispatch(event) {
      const fns = [...(this._listeners.get(event.type) ?? [])];
      for (const fn of fns) fn(event);
    }
  }

  class FakeAnimation extends FakeEventTarget {
    constructor(keyframes, options) {
      super();
      this.keyframes = keyframes;
      this.options = options;
      this.cancelled = false;
      this.finished = false;
      this.onfinish = null;
      this.oncancel = null;
    }
    cancel() {
      if (this.cancelled) return;
      this.cancelled = true;
      this.oncancel?.();
      this.dispatch({ type: "cancel" });
    }
    finish() {
      if (this.finished) return;
      this.finished = true;
      this.onfinish?.();
      this.dispatch({ type: "finish" });
    }
  }

  class FakeElement extends FakeEventTarget {
    constructor(parent = null) {
      super();
      this.parentElement = parent;
      this.style = { transform: "", transition: "", opacity: "0" };
      this._clientWidth = 400;
      this._offsetWidth = 400;
      this._scrollWidth = 400;
      this.scrollTop = 0;
      this._overflowX = "visible";
      this._matchesSelectors = new Set();
      this._children = new Set();
      this.animations = [];
      if (parent) parent._children.add(this);
    }
    get clientWidth() {
      counters.clientWidth += 1;
      return this._clientWidth;
    }
    set clientWidth(v) {
      this._clientWidth = v;
    }
    get offsetWidth() {
      counters.offsetWidth += 1;
      return this._offsetWidth;
    }
    set offsetWidth(v) {
      this._offsetWidth = v;
    }
    get scrollWidth() {
      counters.scrollWidth += 1;
      return this._scrollWidth;
    }
    set scrollWidth(v) {
      this._scrollWidth = v;
    }
    contains(el) {
      let cur = el;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        for (const token of cur._matchesSelectors) {
          if (selector.includes(token)) return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    }
    animate(keyframes, options) {
      const anim = new FakeAnimation(keyframes, options);
      this.animations.push(anim);
      return anim;
    }
  }

  const fakeDoc = new FakeEventTarget();
  let isModal = modalOpen;
  fakeDoc.querySelector = () => {
    counters.querySelector += 1;
    return isModal ? {} : null;
  };

  let nextTimerId = 1;
  const activeTimers = new Map();
  const clearedTimerIds = [];
  let nextRafId = 1;
  const activeRafs = new Map();
  const cancelledRafIds = [];

  const resizeObservers = [];
  class FakeResizeObserver {
    constructor(cb) {
      this._cb = cb;
      this.observed = new Set();
      this.disconnected = false;
      resizeObservers.push(this);
    }
    observe(target) {
      this.observed.add(target);
      this._cb([{ target, contentRect: { width: target._clientWidth } }]);
    }
    disconnect() {
      this.disconnected = true;
      this.observed.clear();
    }
  }

  const narrowMql = new FakeEventTarget();
  narrowMql.matches = narrow;

  let currentSelection = selection;
  const fakeWindow = {
    innerWidth: 400,
    matchMedia: (query) => {
      if (query.includes("max-width: 1023px")) return narrowMql;
      if (query.includes("pointer: coarse")) return { matches: touch };
      if (query.includes("prefers-reduced-motion: reduce")) return { matches: reducedMotion };
      return { matches: false };
    },
    getSelection: () => currentSelection,
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      activeTimers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      if (activeTimers.has(id)) {
        activeTimers.delete(id);
        clearedTimerIds.push(id);
      }
    },
    requestAnimationFrame: (fn) => {
      const id = nextRafId++;
      activeRafs.set(id, fn);
      return id;
    },
    cancelAnimationFrame: (id) => {
      if (activeRafs.has(id)) {
        activeRafs.delete(id);
        cancelledRafIds.push(id);
      }
    },
    getComputedStyle: (el) => {
      counters.getComputedStyle += 1;
      return { overflowX: el?._overflowX ?? "visible" };
    },
  };

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    ResizeObserver: globalThis.ResizeObserver,
  };
  globalThis.window = fakeWindow;
  globalThis.document = fakeDoc;
  globalThis.Element = FakeElement;
  globalThis.HTMLElement = FakeElement;
  globalThis.ResizeObserver = FakeResizeObserver;

  const main = new FakeElement();
  const content = new FakeElement(main);
  const pill = new FakeElement();
  pill.style.transform = "translate3d(100%, 0, 0)";
  const indicator = new FakeElement();
  const arrow = new FakeElement();

  const makeTouchEvent = (type, touches, { target = content, defaultPrevented = false } = {}) => {
    const ev = {
      type,
      target,
      touches,
      defaultPrevented,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    return ev;
  };

  // Dispatch in realistic DOM bubbling order: scroller (main) -> document.
  const dispatchTouch = (type, touches, opts) => {
    const ev = makeTouchEvent(type, touches, opts);
    main.dispatch(ev);
    fakeDoc.dispatch(ev);
    return ev;
  };

  const flushRafs = () => {
    const entries = [...activeRafs.entries()];
    activeRafs.clear();
    for (const [, fn] of entries) fn();
  };

  const flushTimers = () => {
    const entries = [...activeTimers.entries()];
    activeTimers.clear();
    for (const [, entry] of entries) entry.fn();
  };

  const setNarrow = (matches) => {
    narrowMql.matches = matches;
    narrowMql.dispatch({ type: "change", matches });
  };

  const restore = () => {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.Element = prev.Element;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.ResizeObserver = prev.ResizeObserver;
  };

  return {
    FakeElement,
    fakeDoc,
    fakeWindow,
    main,
    content,
    pill,
    indicator,
    arrow,
    counters,
    resizeObservers,
    activeTimers,
    clearedTimerIds,
    activeRafs,
    cancelledRafIds,
    setSelection: (next) => {
      currentSelection = next;
    },
    setModalOpen: (next) => {
      isModal = next;
    },
    setNarrow,
    dispatchTouch,
    flushRafs,
    flushTimers,
    restore,
  };
}

test("shared gesture lock coordinates exclusive horizontal and vertical ownership", async () => {
  const {
    claimGestureLock,
    getGestureLock,
    releaseGestureLock,
    resetGestureLock,
  } = await server.ssrLoadModule("./src/utils/gestureLock.ts");

  resetGestureLock();
  assert.equal(getGestureLock(), null);
  assert.equal(claimGestureLock("horizontal"), true);
  assert.equal(getGestureLock(), "horizontal");
  assert.equal(claimGestureLock("vertical"), false, "vertical must yield while horizontal owns the lock");
  assert.equal(claimGestureLock("horizontal"), true, "re-claiming same axis succeeds");

  releaseGestureLock("vertical");
  assert.equal(getGestureLock(), "horizontal", "releasing a non-owning axis must not clear the lock");

  releaseGestureLock("horizontal");
  assert.equal(getGestureLock(), null);

  assert.equal(claimGestureLock("vertical"), true);
  resetGestureLock();
  assert.equal(getGestureLock(), null);
});

test("horizontal diagonal swipe claims horizontal lock and suppresses PullToRefresh, while vertical pull locks PullToRefresh and suppresses useTabSwipe", async () => {
  const { attachTabSwipe } = await server.ssrLoadModule("./src/hooks/useTabSwipe.ts");
  const { attachPullToRefresh } = await server.ssrLoadModule("./src/components/PullToRefresh.tsx");
  const { getGestureLock, resetGestureLock } = await server.ssrLoadModule("./src/utils/gestureLock.ts");

  const env = createGestureTestEnv();
  resetGestureLock();
  const phases = [];
  let refreshed = 0;
  let navigated = null;

  const detachPull = attachPullToRefresh({
    scroller: env.main,
    getIndicator: () => env.indicator,
    getArrow: () => env.arrow,
    onRefresh: async () => {
      refreshed += 1;
    },
    setPhase: (p) => phases.push(p),
  });
  const detachSwipe = attachTabSwipe({
    main: env.main,
    getPill: () => env.pill,
    getState: () => ({
      routes: ["/", "/requests", "/subtitles"],
      index: 1,
      navigate: (to) => {
        navigated = to;
      },
    }),
    leading: { current: null },
  });

  try {
    // Verify PullToRefresh and useTabSwipe keep all touch listeners passive on <main>, with zero on document.
    assert.equal(env.fakeDoc.listenerCount(), 0, "neither PullToRefresh nor useTabSwipe may register document touch listeners");
    for (const entry of env.main.listenerOptions) {
      assert.equal(entry.options?.passive, true, `${entry.type} listener on <main> must remain passive`);
    }

    // 1. Diagonal horizontal swipe at scrollTop === 0: dx = -30, dy = 12, then drifts down dx = -50, dy = 80
    env.dispatchTouch("touchstart", [{ clientX: 200, clientY: 100 }]);
    const move1 = env.dispatchTouch("touchmove", [{ clientX: 170, clientY: 112 }]);
    assert.equal(getGestureLock(), "horizontal");
    assert.equal(move1.defaultPrevented, false, "passive touchmove listener must not call preventDefault()");
    assert.equal(env.main.style.transform, "translate3d(-30px, 0, 0)");

    env.dispatchTouch("touchmove", [{ clientX: 150, clientY: 180 }]);
    env.flushRafs();
    assert.equal(getGestureLock(), "horizontal");
    assert.equal(env.indicator.style.opacity, "0", "PullToRefresh indicator must remain hidden during diagonal tab swipe");

    env.dispatchTouch("touchend", []);
    assert.equal(getGestureLock(), null, "touchend must release the gesture lock");
    assert.equal(refreshed, 0);
    assert.equal(navigated, "/subtitles", "diagonal horizontal flick should commit tab navigation");
    env.flushRafs();

    // 2. Vertical pull at scrollTop === 0: dx = 4, dy = 24, then drifts horizontally dx = 40, dy = 140
    env.main.style.transform = "";
    env.pill.style.transform = "translate3d(100%, 0, 0)";
    env.dispatchTouch("touchstart", [{ clientX: 200, clientY: 100 }]);
    const vMove1 = env.dispatchTouch("touchmove", [{ clientX: 204, clientY: 124 }]);
    env.flushRafs();
    assert.equal(getGestureLock(), "vertical");
    assert.equal(vMove1.defaultPrevented, false);
    assert.notEqual(env.indicator.style.opacity, "0", "PullToRefresh indicator must appear on vertical pull");
    assert.equal(env.main.style.transform, "", "useTabSwipe must not translate <main> while vertical owns the lock");

    env.dispatchTouch("touchmove", [{ clientX: 240, clientY: 240 }]);
    env.flushRafs();
    assert.equal(getGestureLock(), "vertical");
    assert.equal(env.main.style.transform, "", "useTabSwipe stays yielded even if finger drifts sideways");
    assert.equal(phases.at(-1), "armed");

    // Multi-touch start resets the shared lock and pull state
    env.dispatchTouch("touchstart", [
      { clientX: 240, clientY: 240 },
      { clientX: 280, clientY: 240 },
    ]);
    assert.equal(getGestureLock(), null, "multi-touch start must reset the gesture lock");
    assert.equal(env.indicator.style.opacity, "0");

    // 3. PullToRefresh yields immediately if event.defaultPrevented is already true
    env.dispatchTouch("touchstart", [{ clientX: 200, clientY: 100 }]);
    env.dispatchTouch("touchmove", [{ clientX: 200, clientY: 160 }], { defaultPrevented: true });
    env.flushRafs();
    assert.equal(getGestureLock(), null);
    assert.equal(env.indicator.style.opacity, "0");
  } finally {
    detachSwipe();
    detachPull();
    env.restore();
    resetGestureLock();
  }
});

test("touchcancel snaps useTabSwipe and leading drawer back without committing, and resets PullToRefresh without refreshing", async () => {
  const { attachTabSwipe } = await server.ssrLoadModule("./src/hooks/useTabSwipe.ts");
  const { attachPullToRefresh } = await server.ssrLoadModule("./src/components/PullToRefresh.tsx");
  const { getGestureLock, resetGestureLock } = await server.ssrLoadModule("./src/utils/gestureLock.ts");

  const env = createGestureTestEnv();
  resetGestureLock();
  const navigated = [];
  const leadingEvents = [];
  let refreshed = 0;
  const phases = [];
  let routeIndex = 1;

  const detachPull = attachPullToRefresh({
    scroller: env.main,
    getIndicator: () => env.indicator,
    getArrow: () => env.arrow,
    onRefresh: async () => {
      refreshed += 1;
    },
    setPhase: (p) => phases.push(p),
  });
  const detachSwipe = attachTabSwipe({
    main: env.main,
    getPill: () => env.pill,
    getState: () => ({
      routes: ["/", "/requests", "/subtitles"],
      index: routeIndex,
      navigate: (to) => navigated.push(to),
    }),
    leading: {
      current: {
        start: () => leadingEvents.push("start"),
        move: (dx) => leadingEvents.push(`move:${dx}`),
        end: (commit) => leadingEvents.push(`end:${commit}`),
      },
    },
  });

  try {
    // Pager drag well past TAB_SWIPE_COMMIT_FRACTION (0.25 * 400 = 100px) -> touchcancel must snap back
    env.pill.style.transform = "translate3d(100%, 0, 0)";
    env.dispatchTouch("touchstart", [{ clientX: 300, clientY: 120 }]);
    env.dispatchTouch("touchmove", [{ clientX: 120, clientY: 122 }]);
    assert.equal(getGestureLock(), "horizontal");
    assert.equal(env.main.style.transform, "translate3d(-180px, 0, 0)");

    env.dispatchTouch("touchcancel", []);
    assert.equal(getGestureLock(), null);
    assert.equal(navigated.length, 0, "touchcancel must never call navigate");
    assert.equal(env.pill.style.transform, "translate3d(100%, 0, 0)", "tab pill must snap back on touchcancel");
    assert.equal(env.main.style.transform, "", "<main> must settle back to 0 on touchcancel");

    // Leading History drawer drag past commit threshold -> touchcancel must call end(false)
    routeIndex = 0;
    env.dispatchTouch("touchstart", [{ clientX: 60, clientY: 120 }]);
    env.dispatchTouch("touchmove", [{ clientX: 240, clientY: 122 }]);
    assert.equal(getGestureLock(), "horizontal");
    env.dispatchTouch("touchcancel", []);
    assert.equal(getGestureLock(), null);
    assert.deepEqual(leadingEvents, ["start", "move:180", "end:false"]);

    // PullToRefresh armed -> touchcancel must reset without calling onRefresh
    env.dispatchTouch("touchstart", [{ clientX: 200, clientY: 100 }]);
    env.dispatchTouch("touchmove", [{ clientX: 200, clientY: 260 }]);
    env.flushRafs();
    assert.equal(phases.at(-1), "armed");
    assert.equal(getGestureLock(), "vertical");

    env.dispatchTouch("touchcancel", []);
    assert.equal(getGestureLock(), null);
    assert.equal(refreshed, 0, "touchcancel must never trigger onRefresh");
    assert.equal(phases.at(-1), "idle");
    assert.equal(env.indicator.style.opacity, "0");
  } finally {
    detachSwipe();
    detachPull();
    env.restore();
    resetGestureLock();
  }
});

test("useTabSwipe bypasses horizontal drags when window.getSelection() has a non-collapsed range", async () => {
  const { attachTabSwipe, hasActiveTextSelection } = await server.ssrLoadModule("./src/hooks/useTabSwipe.ts");
  const { getGestureLock, resetGestureLock } = await server.ssrLoadModule("./src/utils/gestureLock.ts");

  const env = createGestureTestEnv({
    selection: { isCollapsed: false, rangeCount: 1, toString: () => "selected text" },
  });
  resetGestureLock();
  const detachSwipe = attachTabSwipe({
    main: env.main,
    getPill: () => env.pill,
    getState: () => ({
      routes: ["/", "/requests", "/subtitles"],
      index: 1,
      navigate: () => {
        throw new Error("should not navigate during active text selection");
      },
    }),
    leading: { current: null },
  });

  try {
    assert.equal(hasActiveTextSelection(), true);

    // 1. Selection active on touchstart
    env.dispatchTouch("touchstart", [{ clientX: 250, clientY: 150 }]);
    const move1 = env.dispatchTouch("touchmove", [{ clientX: 120, clientY: 152 }]);
    assert.equal(move1.defaultPrevented, false);
    assert.equal(getGestureLock(), null);
    assert.equal(env.main.style.transform, "");

    // 2. Selection becomes non-collapsed after touchstart, before horizontal lock in onMove
    env.setSelection({ isCollapsed: true, rangeCount: 0, toString: () => "" });
    assert.equal(hasActiveTextSelection(), false);
    env.dispatchTouch("touchstart", [{ clientX: 250, clientY: 150 }]);
    env.setSelection({ isCollapsed: false, rangeCount: 1, toString: () => "dragged selection" });
    const move2 = env.dispatchTouch("touchmove", [{ clientX: 120, clientY: 152 }]);
    assert.equal(move2.defaultPrevented, false);
    assert.equal(getGestureLock(), null);
    assert.equal(env.main.style.transform, "");
  } finally {
    detachSwipe();
    env.restore();
    resetGestureLock();
  }
});

test("useTabSwipe settles with Web Animations API without flushSync or offsetWidth, respects reduced motion, and cancels cleanly", async () => {
  const { attachTabSwipe, TAB_SWIPE_EASE } = await server.ssrLoadModule("./src/hooks/useTabSwipe.ts");
  const { resetGestureLock } = await server.ssrLoadModule("./src/utils/gestureLock.ts");

  const tabSwipeSrc = readSrc("hooks/useTabSwipe.ts");
  assert.doesNotMatch(tabSwipeSrc, /\bflushSync\b/, "useTabSwipe must not use flushSync");
  assert.doesNotMatch(tabSwipeSrc, /\.offsetWidth\b/, "useTabSwipe must not force layout via offsetWidth");
  assert.doesNotMatch(tabSwipeSrc, /document\.addEventListener/, "useTabSwipe must not attach listeners to document");
  assert.doesNotMatch(tabSwipeSrc, /passive:\s*false/, "useTabSwipe must not register non-passive listeners");
  assert.doesNotMatch(tabSwipeSrc, /preventDefault\(/, "useTabSwipe must not call preventDefault()");

  const env = createGestureTestEnv({ reducedMotion: false });
  resetGestureLock();
  const navigated = [];
  const detachSwipe = attachTabSwipe({
    main: env.main,
    getPill: () => env.pill,
    getState: () => ({
      routes: ["/", "/requests", "/subtitles"],
      index: 1,
      navigate: (to) => navigated.push(to),
    }),
    leading: { current: null },
  });

  try {
    // 1. Committed swipe navigates asynchronously and settles via rAF + main.animate with zero offsetWidth reads
    env.dispatchTouch("touchstart", [{ clientX: 300, clientY: 120 }]);
    env.dispatchTouch("touchmove", [{ clientX: 140, clientY: 122 }]);
    env.dispatchTouch("touchend", []);

    assert.deepEqual(navigated, ["/subtitles"]);
    assert.equal(env.counters.offsetWidth, 0, "committed swipe must not read main.offsetWidth");
    assert.equal(env.main.style.transform, "");
    assert.equal(env.main.animations.length, 0, "committed settle animation must wait until next animation frame");
    assert.equal(env.activeRafs.size, 1);

    env.flushRafs();
    assert.equal(env.main.animations.length, 1, "committed swipe must trigger main.animate after render frame");
    const commitAnim = env.main.animations[0];
    assert.deepEqual(commitAnim.keyframes, [
      { transform: "translate3d(240px, 0, 0)" },
      { transform: "translate3d(0, 0, 0)" },
    ]);
    assert.deepEqual(commitAnim.options, { duration: 380, easing: TAB_SWIPE_EASE });

    // 2. Starting a new gesture cancels the in-flight WAAPI animation cleanly
    env.dispatchTouch("touchstart", [{ clientX: 200, clientY: 120 }]);
    assert.equal(commitAnim.cancelled, true, "starting a new gesture must cancel any in-flight WAAPI settle animation");

    // 3. Spring-back settle starts main.animate immediately and cancels on unmount
    env.dispatchTouch("touchmove", [{ clientX: 160, clientY: 122 }]);
    env.dispatchTouch("touchend", []);
    assert.equal(env.main.animations.length, 2);
    const springAnim = env.main.animations[1];
    assert.equal(springAnim.cancelled, false);

    detachSwipe();
    assert.equal(springAnim.cancelled, true, "unmount/cleanup must cancel in-flight WAAPI animation");
  } finally {
    detachSwipe();
    env.restore();
    resetGestureLock();
  }

  // 4. Reduced motion skips WAAPI settle animation completely
  const rmEnv = createGestureTestEnv({ reducedMotion: true });
  resetGestureLock();
  const rmNavigated = [];
  const detachRm = attachTabSwipe({
    main: rmEnv.main,
    getPill: () => rmEnv.pill,
    getState: () => ({
      routes: ["/", "/requests", "/subtitles"],
      index: 1,
      navigate: (to) => rmNavigated.push(to),
    }),
    leading: { current: null },
  });

  try {
    rmEnv.dispatchTouch("touchstart", [{ clientX: 300, clientY: 120 }]);
    rmEnv.dispatchTouch("touchmove", [{ clientX: 140, clientY: 122 }]);
    rmEnv.dispatchTouch("touchend", []);
    rmEnv.flushRafs();
    assert.deepEqual(rmNavigated, ["/subtitles"]);
    assert.equal(rmEnv.main.animations.length, 0, "reduced motion must skip WAAPI settle animation");
    assert.equal(rmEnv.activeRafs.size, 0);
    assert.equal(rmEnv.main.style.transform, "");
  } finally {
    detachRm();
    rmEnv.restore();
    resetGestureLock();
  }
});

test("useTabSwipe gates listeners on narrow viewports and touch capability and responds to viewport changes", async () => {
  const { attachTabSwipe } = await server.ssrLoadModule("./src/hooks/useTabSwipe.ts");
  const { resetGestureLock } = await server.ssrLoadModule("./src/utils/gestureLock.ts");

  // 1. Non-touch device registers zero listeners on <main> or document
  const nonTouchEnv = createGestureTestEnv({ touch: false, narrow: true });
  resetGestureLock();
  const detachNonTouch = attachTabSwipe({
    main: nonTouchEnv.main,
    getPill: () => nonTouchEnv.pill,
    getState: () => ({ routes: ["/", "/requests"], index: 0, navigate: () => {} }),
    leading: { current: null },
  });
  try {
    assert.equal(nonTouchEnv.main.listenerCount(), 0, "non-touch device must register zero listeners on <main>");
    assert.equal(nonTouchEnv.fakeDoc.listenerCount(), 0, "non-touch device must register zero listeners on document");
    assert.equal(nonTouchEnv.resizeObservers.length, 0);
  } finally {
    detachNonTouch();
    nonTouchEnv.restore();
  }

  // 2. Desktop viewport (>= 1024px) registers zero listeners initially, attaches when resized narrow, detaches when wide
  const desktopEnv = createGestureTestEnv({ touch: true, narrow: false });
  resetGestureLock();
  const detachDesktop = attachTabSwipe({
    main: desktopEnv.main,
    getPill: () => desktopEnv.pill,
    getState: () => ({ routes: ["/", "/requests"], index: 0, navigate: () => {} }),
    leading: { current: null },
  });
  try {
    assert.equal(desktopEnv.main.listenerCount(), 0, "desktop viewport must register zero touch listeners on <main>");
    assert.equal(desktopEnv.fakeDoc.listenerCount(), 0, "desktop viewport must register zero touch listeners on document");

    desktopEnv.setNarrow(true);
    assert.equal(desktopEnv.main.listenerCount(), 4, "resizing to narrow viewport must attach the 4 passive touch listeners");
    assert.equal(desktopEnv.fakeDoc.listenerCount(), 0);
    assert.equal(desktopEnv.resizeObservers.length, 1);

    desktopEnv.setNarrow(false);
    assert.equal(desktopEnv.main.listenerCount(), 0, "resizing back to desktop must detach all touch listeners");
    assert.equal(desktopEnv.resizeObservers[0].disconnected, true, "resizing back to desktop must disconnect ResizeObserver");
  } finally {
    detachDesktop();
    desktopEnv.restore();
    resetGestureLock();
  }
});

test("ordinary taps and vertical scrolls execute zero layout reads or modal DOM queries in useTabSwipe", async () => {
  const { attachTabSwipe } = await server.ssrLoadModule("./src/hooks/useTabSwipe.ts");
  const { resetGestureLock } = await server.ssrLoadModule("./src/utils/gestureLock.ts");

  const env = createGestureTestEnv({ touch: true, narrow: true });
  resetGestureLock();
  const detachSwipe = attachTabSwipe({
    main: env.main,
    getPill: () => env.pill,
    getState: () => ({ routes: ["/", "/requests", "/subtitles"], index: 1, navigate: () => {} }),
    leading: { current: null },
  });

  try {
    // 1. Ordinary tap (touchstart -> touchend)
    env.dispatchTouch("touchstart", [{ clientX: 200, clientY: 200 }]);
    env.dispatchTouch("touchend", []);
    assert.equal(env.counters.getComputedStyle, 0, "tap must not call getComputedStyle");
    assert.equal(env.counters.querySelector, 0, "tap must not call isModalOpen / document.querySelector");
    assert.equal(env.counters.scrollWidth, 0, "tap must not read scrollWidth");
    assert.equal(env.counters.clientWidth, 0, "tap must not read clientWidth");

    // 2. Vertical scroll (touchstart -> vertical touchmove -> touchend)
    env.dispatchTouch("touchstart", [{ clientX: 200, clientY: 200 }]);
    env.dispatchTouch("touchmove", [{ clientX: 202, clientY: 230 }]);
    env.dispatchTouch("touchmove", [{ clientX: 204, clientY: 300 }]);
    env.dispatchTouch("touchend", []);
    assert.equal(env.counters.getComputedStyle, 0, "vertical scroll must not call getComputedStyle");
    assert.equal(env.counters.querySelector, 0, "vertical scroll must not call isModalOpen / document.querySelector");
    assert.equal(env.counters.scrollWidth, 0, "vertical scroll must not read scrollWidth");
    assert.equal(env.counters.clientWidth, 0, "vertical scroll must not read clientWidth");
  } finally {
    detachSwipe();
    env.restore();
    resetGestureLock();
  }
});

test("deferred horizontal checks respect IGNORE_SELECTOR, open modals, SwipeRow left-swipes, and scrollsSideways containers", async () => {
  const { attachTabSwipe } = await server.ssrLoadModule("./src/hooks/useTabSwipe.ts");
  const { resetGestureLock } = await server.ssrLoadModule("./src/utils/gestureLock.ts");

  const env = createGestureTestEnv({ touch: true, narrow: true });
  resetGestureLock();
  const navigated = [];
  const detachSwipe = attachTabSwipe({
    main: env.main,
    getPill: () => env.pill,
    getState: () => ({
      routes: ["/", "/requests", "/subtitles"],
      index: 1,
      navigate: (to) => navigated.push(to),
    }),
    leading: { current: null },
  });

  try {
    // 1. IGNORE_SELECTOR target
    const ignored = new env.FakeElement(env.main);
    ignored._matchesSelectors.add("[data-no-tab-swipe]");
    env.dispatchTouch("touchstart", [{ clientX: 300, clientY: 120 }], { target: ignored });
    env.dispatchTouch("touchmove", [{ clientX: 120, clientY: 122 }], { target: ignored });
    env.dispatchTouch("touchend", [], { target: ignored });
    assert.equal(navigated.length, 0, "IGNORE_SELECTOR must block tab swipe");

    // 2. Open modal (deferred check on horizontal lock)
    env.setModalOpen(true);
    env.dispatchTouch("touchstart", [{ clientX: 300, clientY: 120 }]);
    env.dispatchTouch("touchmove", [{ clientX: 120, clientY: 122 }]);
    env.dispatchTouch("touchend", []);
    assert.equal(navigated.length, 0, "open modal must block horizontal tab swipe");
    env.setModalOpen(false);

    // 3. Closed SwipeRow owns left swipes (dx < 0) but yields right swipes (dx > 0) to previous tab
    const row = new env.FakeElement(env.main);
    row._matchesSelectors.add("[data-swipe-row]");
    env.dispatchTouch("touchstart", [{ clientX: 300, clientY: 120 }], { target: row });
    env.dispatchTouch("touchmove", [{ clientX: 120, clientY: 122 }], { target: row });
    env.dispatchTouch("touchend", [], { target: row });
    assert.equal(navigated.length, 0, "SwipeRow must keep left swipes");

    env.dispatchTouch("touchstart", [{ clientX: 100, clientY: 120 }], { target: row });
    env.dispatchTouch("touchmove", [{ clientX: 280, clientY: 122 }], { target: row });
    env.dispatchTouch("touchend", [], { target: row });
    assert.deepEqual(navigated, ["/"], "SwipeRow must still allow right swipe to previous tab");
    env.flushRafs();

    // 4. Horizontal scroller ancestor (scrollsSideways) yields cleanly to native scrolling
    const strip = new env.FakeElement(env.main);
    strip._scrollWidth = 900;
    strip._clientWidth = 360;
    strip._overflowX = "auto";
    const chip = new env.FakeElement(strip);
    env.dispatchTouch("touchstart", [{ clientX: 300, clientY: 120 }], { target: chip });
    env.dispatchTouch("touchmove", [{ clientX: 120, clientY: 122 }], { target: chip });
    env.dispatchTouch("touchend", [], { target: chip });
    assert.deepEqual(navigated, ["/"], "scrollsSideways container must keep horizontal pan");
  } finally {
    detachSwipe();
    env.restore();
    resetGestureLock();
  }
});

test("useSwipeBack attaches passive listeners to targetRef.current instead of document and navigates back on commit", async () => {
  const swipeBackSrc = readSrc("hooks/useSwipeBack.ts");
  assert.doesNotMatch(swipeBackSrc, /document\.addEventListener/, "useSwipeBack must not attach listeners to document");
  assert.doesNotMatch(swipeBackSrc, /passive:\s*false/, "useSwipeBack must not register non-passive listeners");
  assert.doesNotMatch(swipeBackSrc, /preventDefault\(/, "useSwipeBack must not call preventDefault()");

  const { attachSwipeBack } = await server.ssrLoadModule("./src/hooks/useSwipeBack.ts");
  const env = createGestureTestEnv();
  const page = new env.FakeElement();
  let backCalls = 0;

  const detach = attachSwipeBack({
    target: page,
    onBack: () => {
      backCalls += 1;
    },
  });

  try {
    assert.equal(env.fakeDoc.listenerCount(), 0, "attachSwipeBack must not register document listeners");
    assert.equal(page.listenerCount(), 4, "attachSwipeBack must attach 4 touch listeners to target");
    for (const entry of page.listenerOptions) {
      assert.equal(entry.options?.passive, true, `useSwipeBack ${entry.type} listener must be passive`);
    }

    // Touch away from left edge does not query modal or track
    page.dispatch({ type: "touchstart", touches: [{ clientX: 100, clientY: 100 }] });
    assert.equal(env.counters.querySelector, 0, "non-edge touch must not call isModalOpen");

    // Left-edge horizontal swipe past commit fraction calls onBack without calling preventDefault
    const startEv = { type: "touchstart", touches: [{ clientX: 12, clientY: 150 }], defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    const moveEv = { type: "touchmove", touches: [{ clientX: 200, clientY: 154 }], defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    page.dispatch(startEv);
    page.dispatch(moveEv);
    assert.equal(moveEv.defaultPrevented, false);
    assert.equal(page.style.transform, "translate3d(188px, 0, 0)");

    page.dispatch({ type: "touchend", touches: [] });
    env.flushTimers();
    env.flushRafs();
    assert.equal(backCalls, 1, "left-edge swipe past threshold must invoke onBack");
  } finally {
    detach();
    env.restore();
  }
});
