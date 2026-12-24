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

test("tab-swipe edge zone sits strictly outside the iOS swipe-back edge zone", async () => {
  const { SWIPE_BACK_EDGE_PX } = await server.ssrLoadModule("./src/hooks/useSwipeBack.ts");
  const { TAB_SWIPE_EDGE_PX } = await server.ssrLoadModule("./src/hooks/useTabSwipe.ts");

  assert.equal(SWIPE_BACK_EDGE_PX, 26);
  assert.ok(
    TAB_SWIPE_EDGE_PX > SWIPE_BACK_EDGE_PX,
    `Expected TAB_SWIPE_EDGE_PX (${TAB_SWIPE_EDGE_PX}) > SWIPE_BACK_EDGE_PX (${SWIPE_BACK_EDGE_PX})`,
  );

  const swipeBackSrc = readSrc("hooks/useSwipeBack.ts");
  assert.match(swipeBackSrc, /export const SWIPE_BACK_EDGE_PX = 26/);
  assert.match(swipeBackSrc, /touch\.clientX > SWIPE_BACK_EDGE_PX/);
});

test("in-tab sub-views opt out of tab swipes while keeping root screens swipeable", () => {
  const subtitles = readSrc("pages/Subtitles.tsx");
  assert.match(
    subtitles,
    /data-no-tab-swipe=\{selected \? "" : undefined\}/,
    "Subtitles detail view must opt out of tab swipes when selected is truthy",
  );

  const guides = readSrc("pages/Guides.tsx");
  assert.match(
    guides,
    /if \(wizardSelectedGuide\)[\s\S]*?<div ref=\{rootRef\} data-no-tab-swipe=""/,
    "Guides Step 2 must opt out of tab swipes when wizardSelectedGuide is truthy",
  );

  const requests = readSrc("pages/Requests.tsx");
  assert.match(
    requests,
    /data-no-tab-swipe=\{searchActive \? "" : undefined\}/,
    "Requests Discover search must opt out of tab swipes when searchActive is true",
  );
});

test("PullToRefresh locks to vertical pulls and rejects horizontal, diagonal, and upward drags", async () => {
  const { PULL_AXIS_LOCK_PX, resolvePullAxis } = await server.ssrLoadModule(
    "./src/components/PullToRefresh.tsx",
  );

  assert.equal(PULL_AXIS_LOCK_PX, 10);

  // Before crossing the lock threshold, axis stays pending so the indicator stays hidden.
  assert.equal(resolvePullAxis("pending", 0, 0), "pending");
  assert.equal(resolvePullAxis("pending", 9, 4), "pending");
  assert.equal(resolvePullAxis("pending", 4, 9), "pending");

  // Angled horizontal drags and diagonal ties are rejected.
  assert.equal(resolvePullAxis("pending", 12, 6), "rejected", "rightward angled drag");
  assert.equal(resolvePullAxis("pending", -12, 6), "rejected", "leftward angled drag");
  assert.equal(resolvePullAxis("pending", 10, 10), "rejected", "diagonal tie rejects pull");
  assert.equal(resolvePullAxis("pending", -10, 10), "rejected", "left diagonal tie rejects pull");

  // Upward or zero-vertical drags are rejected.
  assert.equal(resolvePullAxis("pending", 0, -10), "rejected", "upward scroll");
  assert.equal(resolvePullAxis("pending", 10, 0), "rejected", "pure horizontal drag");
  assert.equal(resolvePullAxis("pending", 2, -14), "rejected", "mostly upward drag");

  // Straight or predominantly downward drags lock to vertical.
  assert.equal(resolvePullAxis("pending", 0, 10), "vertical", "straight downward pull");
  assert.equal(resolvePullAxis("pending", 4, 12), "vertical", "slightly angled downward pull");

  // Once resolved, the axis stays latched for the rest of the gesture.
  assert.equal(resolvePullAxis("rejected", 0, 140), "rejected");
  assert.equal(resolvePullAxis("vertical", 80, 10), "vertical");

  const ptrSrc = readSrc("components/PullToRefresh.tsx");
  assert.match(ptrSrc, /startX = touch\.clientX/);
  assert.match(ptrSrc, /startY = touch\.clientY/);
  assert.match(ptrSrc, /addEventListener\("touchmove", onMove, \{ passive: true \}\)/);
});

function createGestureTestEnv({ selection = null, reducedMotion = false } = {}) {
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
    dispatch(event) {
      const fns = [...(this._listeners.get(event.type) ?? [])];
      for (const fn of fns) fn(event);
    }
  }

  class FakeElement extends FakeEventTarget {
    constructor(parent = null) {
      super();
      this.parentElement = parent;
      this.style = { transform: "", transition: "", opacity: "0" };
      this.clientWidth = 400;
      this.offsetWidth = 400;
      this.scrollWidth = 400;
      this.scrollTop = 0;
      this._children = new Set();
      if (parent) parent._children.add(this);
    }
    contains(el) {
      let cur = el;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    closest() {
      return null;
    }
  }

  const fakeDoc = new FakeEventTarget();
  fakeDoc.querySelector = () => null;

  let nextTimerId = 1;
  const activeTimers = new Map();
  const clearedTimerIds = [];
  let nextRafId = 1;
  const activeRafs = new Map();

  let currentSelection = selection;
  const fakeWindow = {
    innerWidth: 400,
    matchMedia: (query) => ({
      matches: query.includes("max-width: 1023px")
        ? true
        : query.includes("prefers-reduced-motion: reduce")
          ? reducedMotion
          : false,
    }),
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
      activeRafs.delete(id);
    },
    getComputedStyle: () => ({ overflowX: "visible" }),
  };

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
  };
  globalThis.window = fakeWindow;
  globalThis.document = fakeDoc;
  globalThis.Element = FakeElement;
  globalThis.HTMLElement = FakeElement;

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

  const restore = () => {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.Element = prev.Element;
    globalThis.HTMLElement = prev.HTMLElement;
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
    activeTimers,
    clearedTimerIds,
    setSelection: (next) => {
      currentSelection = next;
    },
    dispatchTouch,
    flushRafs,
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
    // Verify PullToRefresh keeps all touch listeners passive.
    for (const entry of env.main.listenerOptions) {
      assert.equal(entry.options?.passive, true, `PullToRefresh ${entry.type} listener must remain passive`);
    }

    // 1. Diagonal horizontal swipe at scrollTop === 0: dx = -30, dy = 12, then drifts down dx = -50, dy = 80
    env.dispatchTouch("touchstart", [{ clientX: 200, clientY: 100 }]);
    const move1 = env.dispatchTouch("touchmove", [{ clientX: 170, clientY: 112 }]);
    assert.equal(getGestureLock(), "horizontal");
    assert.equal(move1.defaultPrevented, true);
    assert.equal(env.main.style.transform, "translate3d(-30px, 0, 0)");

    env.dispatchTouch("touchmove", [{ clientX: 150, clientY: 180 }]);
    env.flushRafs();
    assert.equal(getGestureLock(), "horizontal");
    assert.equal(env.indicator.style.opacity, "0", "PullToRefresh indicator must remain hidden during diagonal tab swipe");

    env.dispatchTouch("touchend", []);
    assert.equal(getGestureLock(), null, "touchend must release the gesture lock");
    assert.equal(refreshed, 0);
    assert.equal(navigated, "/subtitles", "diagonal horizontal flick should commit tab navigation");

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
    assert.equal(move1.defaultPrevented, false, "must not call preventDefault() when text is selected at start");
    assert.equal(getGestureLock(), null);
    assert.equal(env.main.style.transform, "");

    // 2. Selection becomes non-collapsed after touchstart, before horizontal lock in onMove
    env.setSelection({ isCollapsed: true, rangeCount: 0, toString: () => "" });
    assert.equal(hasActiveTextSelection(), false);
    env.dispatchTouch("touchstart", [{ clientX: 250, clientY: 150 }]);
    env.setSelection({ isCollapsed: false, rangeCount: 1, toString: () => "dragged selection" });
    const move2 = env.dispatchTouch("touchmove", [{ clientX: 120, clientY: 152 }]);
    assert.equal(move2.defaultPrevented, false, "must not call preventDefault() when selection becomes active before lock");
    assert.equal(getGestureLock(), null);
    assert.equal(env.main.style.transform, "");
  } finally {
    detachSwipe();
    env.restore();
    resetGestureLock();
  }
});

test("settleMain ignores bubbling child and non-transform transitionend events and cancels pending fallback timers", async () => {
  const { attachTabSwipe } = await server.ssrLoadModule("./src/hooks/useTabSwipe.ts");
  const { resetGestureLock } = await server.ssrLoadModule("./src/utils/gestureLock.ts");

  const env = createGestureTestEnv({ reducedMotion: false });
  resetGestureLock();
  const detachSwipe = attachTabSwipe({
    main: env.main,
    getPill: () => env.pill,
    getState: () => ({
      routes: ["/", "/requests", "/subtitles"],
      index: 1,
      navigate: () => {},
    }),
    leading: { current: null },
  });

  try {
    // Drag short of commit threshold and release -> triggers settleMain
    env.dispatchTouch("touchstart", [{ clientX: 200, clientY: 120 }]);
    env.dispatchTouch("touchmove", [{ clientX: 170, clientY: 122 }]);
    env.dispatchTouch("touchend", []);

    assert.match(env.main.style.transition, /^transform 380ms /, "settleMain must set 380ms transform transition");
    assert.equal(env.activeTimers.size, 1, "settleMain must register one fallback timeout");
    const [firstTimerId] = [...env.activeTimers.keys()];

    // Child bubbling transitionend for transform -> must be ignored
    env.main.dispatch({ type: "transitionend", target: env.content, propertyName: "transform" });
    assert.match(env.main.style.transition, /^transform 380ms /, "child transitionend must not clear main.style.transition");
    assert.equal(env.activeTimers.size, 1);

    // Main transitionend for non-transform property -> must be ignored
    env.main.dispatch({ type: "transitionend", target: env.main, propertyName: "opacity" });
    assert.match(env.main.style.transition, /^transform 380ms /, "non-transform transitionend must not clear main.style.transition");
    assert.equal(env.activeTimers.size, 1);

    // Main transitionend for transform -> clears transition and cancels fallback timer
    env.main.dispatch({ type: "transitionend", target: env.main, propertyName: "transform" });
    assert.equal(env.main.style.transition, "");
    assert.equal(env.activeTimers.size, 0);
    assert.ok(env.clearedTimerIds.includes(firstTimerId));

    // Start another settle, then start a new swipe -> must cancel previous fallback timeout
    env.dispatchTouch("touchstart", [{ clientX: 200, clientY: 120 }]);
    env.dispatchTouch("touchmove", [{ clientX: 160, clientY: 122 }]);
    env.dispatchTouch("touchend", []);
    assert.equal(env.activeTimers.size, 1);
    const [secondTimerId] = [...env.activeTimers.keys()];

    env.dispatchTouch("touchstart", [{ clientX: 200, clientY: 120 }]);
    assert.equal(env.activeTimers.size, 0, "starting a new swipe must cancel the previous fallback timeout");
    assert.ok(env.clearedTimerIds.includes(secondTimerId));

    // Start one more settle, then unmount/cleanup -> must cancel pending fallback timeout
    env.dispatchTouch("touchmove", [{ clientX: 160, clientY: 122 }]);
    env.dispatchTouch("touchend", []);
    assert.equal(env.activeTimers.size, 1);
    const [thirdTimerId] = [...env.activeTimers.keys()];

    detachSwipe();
    assert.equal(env.activeTimers.size, 0, "effect cleanup must cancel any pending settle timeout");
    assert.ok(env.clearedTimerIds.includes(thirdTimerId));
  } finally {
    detachSwipe();
    env.restore();
    resetGestureLock();
  }
});

async function withDrawerStubDom({ reducedMotion = false, initialOffsetWidth = 320 } = {}, fn) {
  let offsetWidthReads = 0;
  let styleWrites = 0;
  let rafScheduled = 0;
  let rafCancelled = 0;
  let nextRafId = 1;
  const activeRafs = new Map();

  class StubStyle {
    constructor() {
      this._transition = "";
      this._transform = "";
      this._opacity = "";
      this._props = new Map();
    }
    get transition() {
      return this._transition;
    }
    set transition(v) {
      styleWrites += 1;
      this._transition = String(v);
    }
    get transform() {
      return this._transform;
    }
    set transform(v) {
      styleWrites += 1;
      this._transform = String(v);
    }
    get opacity() {
      return this._opacity;
    }
    set opacity(v) {
      styleWrites += 1;
      this._opacity = String(v);
    }
    setProperty(k, v) {
      this._props.set(k, String(v));
    }
    getPropertyValue(k) {
      return this._props.get(k) ?? "";
    }
    removeProperty(k) {
      const prev = this._props.get(k) ?? "";
      this._props.delete(k);
      return prev;
    }
  }

  class StubTextNode {
    constructor(text) {
      this.nodeType = 3;
      this.nodeValue = String(text);
      this.parentNode = null;
      this.ownerDocument = null;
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
      this.isConnected = true;
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = new StubStyle();
      this.ownerDocument = null;
      this._className = "";
      this._offsetWidth = initialOffsetWidth;
    }
    get offsetWidth() {
      offsetWidthReads += 1;
      return this._offsetWidth;
    }
    set offsetWidth(v) {
      this._offsetWidth = v;
    }
    get className() {
      return this._className;
    }
    set className(val) {
      this._className = String(val ?? "");
      this.attributes.set("class", this._className);
    }
    get id() {
      return this.attributes.get("id") ?? "";
    }
    set id(val) {
      this.attributes.set("id", String(val));
    }
    get firstChild() {
      return this.children[0] ?? null;
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
      if (name === "class") this._className = String(value);
    }
    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.ownerDocument = this.ownerDocument;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.ownerDocument = this.ownerDocument;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event) {
      const ev = { target: this, currentTarget: this, preventDefault() {}, ...event };
      for (const fn of [...(this.listeners.get(ev.type) ?? [])]) fn(ev);
      return true;
    }
    setPointerCapture() {}
    focus() {}
    contains(other) {
      return other === this || this.children.some((c) => c.contains?.(other));
    }
    getClientRects() {
      return [{ width: 44, height: 44 }];
    }
    querySelectorAll() {
      return [];
    }
  }

  const body = new StubNode("body");
  const documentElement = new StubNode("html");
  const stubDocument = {
    nodeType: 9,
    body,
    documentElement,
    activeElement: null,
    createElement(tag) {
      const el = new StubNode(tag);
      el.ownerDocument = stubDocument;
      return el;
    },
    createElementNS(_ns, tag) {
      return this.createElement(tag);
    },
    createTextNode(text) {
      const n = new StubTextNode(text);
      n.ownerDocument = stubDocument;
      return n;
    },
    getElementById() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener() {},
    removeEventListener() {},
  };
  body.ownerDocument = stubDocument;
  documentElement.ownerDocument = stubDocument;

  class StubHTMLElement {}
  class StubHTMLIFrameElement extends StubHTMLElement {}

  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    HTMLElement: globalThis.HTMLElement,
    HTMLIFrameElement: globalThis.HTMLIFrameElement,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    matchMedia: globalThis.matchMedia,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };

  const stubWindow = {
    document: stubDocument,
    HTMLElement: StubHTMLElement,
    HTMLIFrameElement: StubHTMLIFrameElement,
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    requestAnimationFrame(cb) {
      rafScheduled += 1;
      const id = nextRafId++;
      activeRafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      if (activeRafs.delete(id)) rafCancelled += 1;
    },
    matchMedia: (query) => ({
      matches: query.includes("prefers-reduced-motion: reduce") ? reducedMotion : false,
      addEventListener() {},
      removeEventListener() {},
    }),
    addEventListener() {},
    removeEventListener() {},
  };

  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.HTMLElement = StubHTMLElement;
  globalThis.HTMLIFrameElement = StubHTMLIFrameElement;
  globalThis.document = stubDocument;
  globalThis.window = stubWindow;
  globalThis.requestAnimationFrame = stubWindow.requestAnimationFrame;
  globalThis.cancelAnimationFrame = stubWindow.cancelAnimationFrame;
  globalThis.matchMedia = stubWindow.matchMedia;

  const findDialog = (node = body) => {
    for (const c of node.children) {
      if (c.nodeType === 1) {
        if (c.getAttribute("role") === "dialog") return c;
        const found = findDialog(c);
        if (found) return found;
      }
    }
    return null;
  };

  const flushRafs = () => {
    const entries = [...activeRafs.entries()];
    activeRafs.clear();
    for (const [, cb] of entries) cb(performance.now());
  };

  const resetCounters = () => {
    offsetWidthReads = 0;
    styleWrites = 0;
    rafScheduled = 0;
    rafCancelled = 0;
  };

  try {
    return await fn({
      stubDocument,
      findDialog,
      flushRafs,
      activeRafs,
      resetCounters,
      getCounters: () => ({
        offsetWidthReads,
        styleWrites,
        rafScheduled,
        rafCancelled,
        pendingRafs: activeRafs.size,
      }),
    });
  } finally {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    globalThis.HTMLElement = prev.HTMLElement;
    globalThis.HTMLIFrameElement = prev.HTMLIFrameElement;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
    globalThis.matchMedia = prev.matchMedia;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
  }
}

test("Drawer caches panel width once per drag and coalesces 60 dragTo / pointermove updates into a single rAF", async () => {
  const React = (await import("react")).default;
  const { act, createRef } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { Drawer } = await server.ssrLoadModule("./src/components/Drawer.tsx");

  await withDrawerStubDom({ initialOffsetWidth: 300 }, async (dom) => {
    const container = dom.stubDocument.createElement("div");
    const root = createRoot(container);
    const drawerRef = createRef();

    // 1. Swipe-to-open via dragTo: 60 events in one frame -> 0 extra offsetWidth reads, 1 rAF, 4 style writes
    await act(async () => {
      root.render(
        React.createElement(Drawer, {
          ref: drawerRef,
          open: false,
          peeking: true,
          onClose: () => {},
          title: "History",
          children: React.createElement("div", null, "Body"),
        }),
      );
    });
    const dialog = dom.findDialog();
    assert.ok(dialog);
    dom.resetCounters();

    for (let i = 1; i <= 60; i++) {
      drawerRef.current.dragTo(i * 4);
    }
    assert.equal(dom.getCounters().rafScheduled, 1, "60 dragTo calls in one frame must schedule only 1 rAF");
    assert.equal(dom.getCounters().styleWrites, 0, "dragTo must not write styles synchronously before rAF");
    dom.flushRafs();
    assert.equal(dom.getCounters().offsetWidthReads, 0, "peeking dragTo must reuse cached width without reading offsetWidth");
    assert.equal(dom.getCounters().styleWrites, 4, "rAF flush must write panel+scrim styles once (4 properties)");
    assert.equal(dialog.style.transform, "translate3d(-60px, 0, 0)", "rAF flush must apply latest offset (240 - 300 = -60)");

    // 2. Swipe-to-close via pointer events: 60 pointermoves in one frame -> 1 offsetWidth read, 1 rAF, 4 style writes
    await act(async () => {
      root.render(
        React.createElement(Drawer, {
          ref: drawerRef,
          open: true,
          peeking: false,
          onClose: () => {},
          title: "History",
          children: React.createElement("div", null, "Body"),
        }),
      );
    });
    const reactPropsKey = Object.keys(dialog).find((k) => k.startsWith("__reactProps$"));
    const props = dialog[reactPropsKey];
    dom.resetCounters();

    props.onPointerDown({ clientX: 300, clientY: 100, pointerId: 1, pointerType: "touch", currentTarget: dialog });
    for (let i = 1; i <= 60; i++) {
      props.onPointerMove({
        clientX: 300 - (10 + i * 2),
        clientY: 100,
        pointerId: 1,
        pointerType: "touch",
        currentTarget: dialog,
      });
    }
    assert.equal(dom.getCounters().offsetWidthReads, 1, "pointermove drag must read offsetWidth once and cache it");
    assert.equal(dom.getCounters().rafScheduled, 1, "60 pointermove events must coalesce to 1 rAF");
    assert.equal(dom.getCounters().styleWrites, 0, "pointermove must defer style writes to rAF");

    dom.flushRafs();
    assert.equal(dom.getCounters().offsetWidthReads, 1, "rAF flush must reuse cached width");
    assert.equal(dom.getCounters().styleWrites, 4, "rAF flush must write styles once");
    assert.equal(dialog.style.transform, "translate3d(-130px, 0, 0)");

    // Release short of commit threshold -> springs back without extra offsetWidth read and clears cache
    let closed = false;
    await act(async () => {
      root.render(
        React.createElement(Drawer, {
          ref: drawerRef,
          open: true,
          peeking: false,
          onClose: () => {
            closed = true;
          },
          title: "History",
          children: React.createElement("div", null, "Body"),
        }),
      );
    });
    const props2 = dialog[Object.keys(dialog).find((k) => k.startsWith("__reactProps$"))];
    dom.resetCounters();
    props2.onPointerDown({ clientX: 300, clientY: 100, pointerId: 2, pointerType: "touch", currentTarget: dialog });
    props2.onPointerMove({ clientX: 280, clientY: 100, pointerId: 2, pointerType: "touch", currentTarget: dialog });
    assert.equal(dom.getCounters().pendingRafs, 1);
    // Cancel before rAF fires -> pending frame must be cancelled
    props2.onPointerCancel();
    assert.equal(dom.getCounters().pendingRafs, 0, "onPointerCancel must cancel pending drag rAF");
    assert.equal(dom.getCounters().rafCancelled, 1);
    assert.equal(closed, false);

    await act(async () => {
      root.unmount();
    });
  });
});

test("Drawer does not cache zero width, caches first positive width, cancels rAF on settle and unmount, and keeps stable imperative handle", async () => {
  const React = (await import("react")).default;
  const { act, createRef } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { Drawer } = await server.ssrLoadModule("./src/components/Drawer.tsx");

  const drawerSrc = readSrc("components/Drawer.tsx");
  assert.match(
    drawerSrc,
    /useImperativeHandle\([\s\S]*?,\s*\[[^\]]*\]\s*,?\s*\)/,
    "useImperativeHandle in Drawer.tsx must specify a dependency array",
  );

  await withDrawerStubDom({ initialOffsetWidth: 0 }, async (dom) => {
    const container = dom.stubDocument.createElement("div");
    const root = createRoot(container);
    const drawerRef = createRef();

    await act(async () => {
      root.render(
        React.createElement(Drawer, {
          ref: drawerRef,
          open: false,
          peeking: true,
          onClose: () => {},
          title: "History",
          children: React.createElement("div", null, "Body"),
        }),
      );
    });
    const firstHandle = drawerRef.current;
    const dialog = dom.findDialog();
    assert.ok(dialog);
    assert.ok(firstHandle);

    // 1. While offsetWidth === 0, dragTo falls back to 320 without caching 0
    drawerRef.current.dragTo(100);
    dom.flushRafs();
    assert.equal(dialog.style.transform, "translate3d(-220px, 0, 0)", "Zero offsetWidth must fall back to 320");

    // 2. Once offsetWidth becomes positive (280), Drawer caches 280 and stops reading offsetWidth
    dialog.offsetWidth = 280;
    dom.resetCounters();
    drawerRef.current.dragTo(100);
    dom.flushRafs();
    assert.equal(dom.getCounters().offsetWidthReads, 1, "First positive width must be measured once");
    assert.equal(dialog.style.transform, "translate3d(-180px, 0, 0)", "Cached positive width 280 must be used (100 - 280 = -180)");

    drawerRef.current.dragTo(140);
    dom.flushRafs();
    assert.equal(dom.getCounters().offsetWidthReads, 1, "Subsequent moves must reuse cached positive width");
    assert.equal(dialog.style.transform, "translate3d(-140px, 0, 0)");

    // 3. Queued dragTo rAF is cancelled when settle useLayoutEffect runs (e.g. open transitions to true)
    dom.resetCounters();
    drawerRef.current.dragTo(150);
    assert.equal(dom.getCounters().pendingRafs, 1);

    await act(async () => {
      root.render(
        React.createElement(Drawer, {
          ref: drawerRef,
          open: true,
          peeking: false,
          onClose: () => {},
          title: "History",
          children: React.createElement("div", null, "Body"),
        }),
      );
    });
    assert.equal(dom.getCounters().rafCancelled, 1, "settle useLayoutEffect must cancel the pending drag rAF");
    // Flushing any remaining rAFs (e.g. useModalDialog focus frame) must not overwrite settled transform
    dom.flushRafs();
    assert.equal(dialog.style.transform, "translate3d(0px, 0, 0)", "Settled open transform must not be overwritten");

    // 4. Imperative handle stays referentially stable across re-renders
    assert.strictEqual(drawerRef.current, firstHandle, "DrawerHandle must keep stable identity across re-renders");

    // 5. Pending drag rAF is cancelled on unmount
    dom.resetCounters();
    drawerRef.current.dragTo(120);
    assert.equal(dom.getCounters().pendingRafs, 1);
    await act(async () => {
      root.unmount();
    });
    assert.equal(dom.getCounters().pendingRafs, 0, "unmount cleanup must cancel any pending drag rAF");
    assert.equal(dom.getCounters().rafCancelled, 1);
  });
});
