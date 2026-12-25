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
  for (const selector of [
    "input",
    "textarea",
    '[data-swipe-row="open"]',
    "[data-no-tab-swipe]",
    "[data-horizontal-scroll]",
    '[role="slider"]',
  ]) {
    assert.ok(hook.includes(selector), `tab swipes must ignore ${selector}`);
  }
  assert.doesNotMatch(hook, /\bgetComputedStyle\b/, "useTabSwipe must not call getComputedStyle");
  assert.match(hook, /isModalOpen\(\)/, "no tab swipe while a sheet or dialog is open");
  assert.match(hook, /max-width: 1023px/, "tab swipes are for phones and portrait tablets only");
  assert.match(hook, /TAB_SWIPE_EDGE_PX/, "starts at the screen edge belong to the system back gesture");
  assert.match(readSrc("components/SwipeRow.tsx"), /data-swipe-row=\{open \? "open" : "closed"\}/);
  // A closed row keeps swipes to the left (its action) but passes swipes right on.
  assert.match(hook, /\(g\.onRow && dx < 0\)/);
  // Nested horizontal scrollers keep explicit markers / overflow-x-auto and pan-x/pan-y touch-action.
  assert.ok(hook.includes(".overflow-x-auto"), "useTabSwipe must ignore .overflow-x-auto scrollers");
  assert.match(readSrc("components/ScrollFadeStrip.tsx"), /overflow-x-auto/);
  assert.match(readSrc("components/MarkdownTableScroll.tsx"), /overflow-x-auto/);
  assert.match(readSrc("index.css"), /\.overflow-x-auto,\s*\[data-horizontal-scroll\]\s*\{\s*touch-action:\s*pan-x pan-y;/);
});

test("Layout swipes between the tab roots in tab-bar order and lets the pill follow the finger", async () => {
  const layout = readSrc("components/Layout.tsx");
  assert.match(layout, /\[\.\.\.tabs\.map\(\(tab\) => tab\.to\), "\/account"\]/);
  assert.match(layout, /index: swipeRoutes\.indexOf\(location\.pathname\)/);
  assert.match(layout, /ref=\{mobilePillRef\}\s+data-mobile-tab-pill=""/);
  assert.match(layout, /<TabSwipeLeadingContext\.Provider value=\{swipeLeadingRef\}>/);
  assert.match(layout, /window\.matchMedia\("\(max-width: 1023px\)"\)/);
  assert.match(layout, /touch-pan-y/);
  assert.match(layout, /import\("\.\.\/hooks\/useTabSwipe"\)/);
  assert.doesNotMatch(layout, /^import\s+(?!type\b)[^;]*from\s+["']\.\.\/hooks\/useTabSwipe["']/m);
  assert.match(readSrc("App.tsx"), /<Layout prefetchRoute=\{prefetchTabRoute\}>/);

  const shared = await server.ssrLoadModule("./src/hooks/tabSwipeShared.ts");
  const full = await server.ssrLoadModule("./src/hooks/useTabSwipe.ts");
  assert.equal(full.TabSwipeLeadingContext, shared.TabSwipeLeadingContext);
  assert.equal(full.useTabSwipeLeading, shared.useTabSwipeLeading);
  assert.equal(full.TAB_SWIPE_EASE, shared.TAB_SWIPE_EASE);
  assert.equal(full.tabSwipeCommits, shared.tabSwipeCommits);
});

test("swiping right on the chat pulls History out as a left drawer that swipes away", () => {
  const chat = readSrc("pages/Chat.tsx");
  assert.match(chat, /useTabSwipeLeading\(active \? historySwipe : null\)/);
  assert.match(chat, /import \{ Drawer, type DrawerHandle \} from "\.\.\/components\/Drawer";/);
  assert.match(chat, /<Drawer\b/);
  assert.match(chat, /peeking=\{historyPeeking\}/);
  assert.match(chat, /t\("chat\.historySwipeClose"\)/);

  const sheet = readSrc("components/ChatHistorySheet.tsx");
  assert.doesNotMatch(sheet, /SwipeRow/, "a swipe left in the drawer always closes it");

  const drawer = readSrc("components/Drawer.tsx");
  assert.match(drawer, /useModalDialog\(\{ open, onClose, panelRef \}\)/);
  assert.match(drawer, /prefersReducedMotion\(\)/);
  assert.match(drawer, /createPortal\(/);
});

test("Chat pre-warms ChatHistorySheet on idle and replays pending drags on Drawer ref attach", () => {
  const chat = readSrc("pages/Chat.tsx");

  // 1. Idle chunk warmer for ChatHistorySheet on mobile when Chat is active
  assert.match(
    chat,
    /const warmChatHistorySheet = \(\) =>\s*void import\("\.\.\/components\/ChatHistorySheet"\)\.catch\(\(\) => undefined\);/,
    "Chat.tsx must define warmChatHistorySheet using dynamic import",
  );
  assert.match(
    chat,
    /if \(!active \|\| isDesktop \|\| hasWarmedHistorySheetRef\.current\) return;[\s\S]*?warmChatHistorySheet\(\);[\s\S]*?window\.requestIdleCallback\([\s\S]*?window\.setTimeout\([\s\S]*?window\.cancelIdleCallback\([\s\S]*?window\.clearTimeout\(/,
    "Chat.tsx must schedule warmChatHistorySheet on idle when active and !isDesktop with setTimeout fallback and cleanup",
  );

  // 2. Pending drag offset tracking and replay on Drawer ref attachment
  assert.match(
    chat,
    /const pendingHistoryDragRef = useRef<number \| null>\(null\);/,
    "Chat.tsx must track pending horizontal drag distance in pendingHistoryDragRef",
  );
  assert.match(
    chat,
    /const attachHistoryDrawer = useCallback\(\(handle: DrawerHandle \| null\) => \{\s*historyDrawerRef\.current = handle;\s*if \(handle && pendingHistoryDragRef\.current !== null\) \{\s*handle\.dragTo\(pendingHistoryDragRef\.current\);\s*\}\s*\}, \[\]\);/,
    "attachHistoryDrawer must save the handle and immediately replay pendingHistoryDragRef.current",
  );
  assert.match(
    chat,
    /start: \(\) => \{\s*pendingHistoryDragRef\.current = 0;[\s\S]*?move: \(dx\) => \{\s*pendingHistoryDragRef\.current = dx;\s*historyDrawerRef\.current\?\.dragTo\(dx\);\s*\},[\s\S]*?end: \(commit\) => \{\s*pendingHistoryDragRef\.current = null;/,
    "historySwipe must initialize, update, and clear pendingHistoryDragRef across start/move/end",
  );

  // 3. Eager Drawer attaches its ref via attachHistoryDrawer
  assert.match(
    chat,
    /<Drawer\s+ref=\{attachHistoryDrawer\}\s+open=\{showHistory\}\s+peeking=\{historyPeeking\}/,
    "Eager Drawer must attach its ref via attachHistoryDrawer",
  );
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

test("Requests, Subtitles, and Admin keep PullToRefresh and always render the NavBar refresh BarButton", () => {
  const navBar = readSrc("components/NavBar.tsx");
  assert.match(navBar, /aria-busy=\{busy \|\| undefined\}/, "BarButton must expose aria-busy when busy");
  assert.match(readSrc("utils/platform.ts"), /export function isTouchDevice\(\)/, "platform.ts keeps isTouchDevice for PullToRefresh");
  assert.match(readSrc("components/PullToRefresh.tsx"), /isTouchDevice\(\)/, "PullToRefresh still checks isTouchDevice()");

  for (const page of ["pages/Requests.tsx", "pages/Subtitles.tsx", "pages/Admin.tsx"]) {
    const src = readSrc(page);
    assert.match(src, /<PullToRefresh onRefresh=/, `${page} keeps pull to refresh`);
    assert.doesNotMatch(src, /\bisTouchDevice\b/, `${page} must not import or gate refresh button on isTouchDevice`);
    assert.doesNotMatch(src, /\bpullRefreshes\b/, `${page} must not hide refresh button behind pullRefreshes`);
    assert.match(
      src,
      /trailing=\{\s*<BarButton\s+label=\{t\("requests\.refresh"\)\}\s+busy=\{refreshing\}\s+onClick=\{\(\) => void handleManualRefresh\(\)\}\s*>/,
      `${page} must unconditionally render the trailing NavBar refresh BarButton with busy={refreshing}`,
    );
    assert.match(src, /useLiveAnnouncer/, `${page} must use LiveAnnouncer for polite refresh feedback`);
    assert.match(
      src,
      /announce\(t\("common\.pullRefreshing",\s*\{\s*defaultValue:\s*"Refreshing…"\s*\}\),\s*"polite"\)/,
      `${page} must politely announce refresh start via common.pullRefreshing`,
    );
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
  const { SWIPE_BACK_EDGE_PX } = await server.ssrLoadModule("./src/utils/gestureLock.ts");
  const { TAB_SWIPE_EDGE_PX } = await server.ssrLoadModule("./src/hooks/useTabSwipe.ts");

  assert.equal(SWIPE_BACK_EDGE_PX, 26);
  assert.ok(
    TAB_SWIPE_EDGE_PX > SWIPE_BACK_EDGE_PX,
    `Expected TAB_SWIPE_EDGE_PX (${TAB_SWIPE_EDGE_PX}) > SWIPE_BACK_EDGE_PX (${SWIPE_BACK_EDGE_PX})`,
  );

  const swipeBackSrc = readSrc("hooks/useSwipeBack.ts");
  assert.match(swipeBackSrc, /event\.clientX > SWIPE_BACK_EDGE_PX/);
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
  assert.match(ptrSrc, /\["touchmove", onMove as EventListener\][\s\S]*?addEventListener\(type, handler, \{ passive: true \}\)/);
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
      this._classes = new Set();
      this._capturedPointers = new Set();
      this.capturedPointerIds = [];
      this.classList = {
        add: (...cls) => {
          for (const c of cls) this._classes.add(c);
        },
        remove: (...cls) => {
          for (const c of cls) this._classes.delete(c);
        },
        contains: (c) => this._classes.has(c),
      };
      if (parent) parent._children.add(this);
    }
    setPointerCapture(id) {
      this._capturedPointers.add(id);
      this.capturedPointerIds.push(id);
    }
    releasePointerCapture(id) {
      this._capturedPointers.delete(id);
    }
    hasPointerCapture(id) {
      return this._capturedPointers.has(id);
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
      cancelable: true,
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

  const makePointerEvent = (
    type,
    {
      clientX = 0,
      clientY = 0,
      pointerId = 1,
      pointerType = "touch",
      isPrimary = true,
      target = content,
      defaultPrevented = false,
    } = {},
  ) => ({
    type,
    target,
    clientX,
    clientY,
    pointerId,
    pointerType,
    isPrimary,
    cancelable: true,
    defaultPrevented,
    preventDefault() {
      this.defaultPrevented = true;
    },
  });

  const dispatchPointer = (type, opts = {}) => {
    const ev = makePointerEvent(type, opts);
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
    dispatchPointer,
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
    // Listeners live on <main>, never on document. Zero non-passive touchmove listeners remain:
    // PullToRefresh uses passive touch listeners, useTabSwipe uses Pointer Events.
    assert.equal(env.fakeDoc.listenerCount(), 0, "neither PullToRefresh nor useTabSwipe may register document listeners");
    for (const entry of env.main.listenerOptions) {
      assert.notEqual(entry.options?.passive, false, `${entry.type} listener on <main> must never be non-passive`);
      if (entry.type.startsWith("touch")) {
        assert.equal(entry.options?.passive, true, `${entry.type} listener on <main> must remain passive`);
      }
    }

    // 1. Diagonal horizontal swipe at scrollTop === 0: dx = -30, dy = 12, then drifts down dx = -50, dy = 80
    env.dispatchPointer("pointerdown", { clientX: 200, clientY: 100 });
    env.dispatchTouch("touchstart", [{ clientX: 200, clientY: 100 }]);
    env.dispatchPointer("pointermove", { clientX: 170, clientY: 112 });
    env.dispatchTouch("touchmove", [{ clientX: 170, clientY: 112 }]);
    assert.equal(getGestureLock(), "horizontal");
    assert.deepEqual(env.main.capturedPointerIds, [1], "horizontal lock must capture the active pointer");
    assert.equal(env.main.style.transform, "", "drag transform must be deferred to rAF");
    env.flushRafs();
    assert.equal(env.main.style.transform, "translate3d(-30px, 0, 0)");

    env.dispatchPointer("pointermove", { clientX: 150, clientY: 180 });
    env.dispatchTouch("touchmove", [{ clientX: 150, clientY: 180 }]);
    env.flushRafs();
    assert.equal(getGestureLock(), "horizontal");
    assert.equal(env.indicator.style.opacity, "0", "PullToRefresh indicator must remain hidden during diagonal tab swipe");

    env.dispatchPointer("pointerup", { clientX: 150, clientY: 180 });
    env.dispatchTouch("touchend", []);
    assert.equal(getGestureLock(), null, "pointerup/touchend must release the gesture lock");
    assert.equal(refreshed, 0);
    assert.equal(navigated, "/subtitles", "diagonal horizontal flick should commit tab navigation");
    env.flushRafs();

    // 2. Vertical pull at scrollTop === 0: dx = 4, dy = 24, then drifts horizontally dx = 40, dy = 140
    env.main.style.transform = "";
    env.pill.style.transform = "translate3d(100%, 0, 0)";
    env.dispatchPointer("pointerdown", { clientX: 200, clientY: 100 });
    env.dispatchTouch("touchstart", [{ clientX: 200, clientY: 100 }]);
    const vMove1 = env.dispatchTouch("touchmove", [{ clientX: 204, clientY: 124 }]);
    env.dispatchPointer("pointermove", { clientX: 204, clientY: 124 });
    env.flushRafs();
    assert.equal(getGestureLock(), "vertical");
    assert.equal(vMove1.defaultPrevented, false);
    assert.notEqual(env.indicator.style.opacity, "0", "PullToRefresh indicator must appear on vertical pull");
    assert.equal(env.main.style.transform, "", "useTabSwipe must not translate <main> while vertical owns the lock");

    env.dispatchTouch("touchmove", [{ clientX: 240, clientY: 240 }]);
    env.dispatchPointer("pointermove", { clientX: 240, clientY: 240 });
    env.flushRafs();
    assert.equal(getGestureLock(), "vertical");
    assert.equal(env.main.style.transform, "", "useTabSwipe stays yielded even if finger drifts sideways");
    assert.equal(phases.at(-1), "armed");

    // Multi-touch start resets the shared lock and pull state
    env.dispatchPointer("pointerdown", { clientX: 280, clientY: 240, pointerId: 2, isPrimary: false });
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
    // Pager drag well past TAB_SWIPE_COMMIT_FRACTION (0.25 * 400 = 100px) -> pointercancel must snap back
    env.pill.style.transform = "translate3d(100%, 0, 0)";
    env.dispatchPointer("pointerdown", { clientX: 300, clientY: 120 });
    env.dispatchPointer("pointermove", { clientX: 120, clientY: 122 });
    assert.equal(getGestureLock(), "horizontal");
    env.flushRafs();
    assert.equal(env.main.style.transform, "translate3d(-180px, 0, 0)");

    env.dispatchPointer("pointercancel", { clientX: 120, clientY: 122 });
    assert.equal(getGestureLock(), null);
    assert.equal(navigated.length, 0, "pointercancel must never call navigate");
    assert.equal(env.pill.style.transform, "translate3d(100%, 0, 0)", "tab pill must snap back on pointercancel");
    assert.equal(env.main.style.transform, "", "<main> must settle back to 0 on pointercancel");

    // Leading History drawer drag past commit threshold -> pointercancel must call end(false)
    routeIndex = 0;
    env.dispatchPointer("pointerdown", { clientX: 60, clientY: 120 });
    env.dispatchPointer("pointermove", { clientX: 240, clientY: 122 });
    assert.equal(getGestureLock(), "horizontal");
    env.dispatchPointer("pointercancel", { clientX: 240, clientY: 122 });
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

    // 1. Selection active on pointerdown
    env.dispatchPointer("pointerdown", { clientX: 250, clientY: 150 });
    env.dispatchPointer("pointermove", { clientX: 120, clientY: 152 });
    env.flushRafs();
    assert.equal(getGestureLock(), null);
    assert.equal(env.main.style.transform, "");

    // 2. Selection becomes non-collapsed after pointerdown, before horizontal lock in onMove
    env.setSelection({ isCollapsed: true, rangeCount: 0, toString: () => "" });
    assert.equal(hasActiveTextSelection(), false);
    env.dispatchPointer("pointerdown", { clientX: 250, clientY: 150 });
    env.setSelection({ isCollapsed: false, rangeCount: 1, toString: () => "dragged selection" });
    env.dispatchPointer("pointermove", { clientX: 120, clientY: 152 });
    env.flushRafs();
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
  assert.doesNotMatch(tabSwipeSrc, /passive:\s*false/, "useTabSwipe must not register non-passive touch listeners");
  assert.doesNotMatch(tabSwipeSrc, /addEventListener\(\s*["']touch/, "useTabSwipe must use Pointer Events instead of TouchEvent listeners");

  const env = createGestureTestEnv({ reducedMotion: false });
  resetGestureLock();
  const navigated = [];
  let shownIndex = 1;
  const detachSwipe = attachTabSwipe({
    main: env.main,
    getPill: () => env.pill,
    getState: () => ({
      routes: ["/", "/requests", "/subtitles"],
      index: shownIndex,
      navigate: (to) => navigated.push(to),
    }),
    leading: { current: null },
  });

  try {
    // 1. Committed swipe coalesces 60 pointermoves into 1 rAF, cancels pending rAF on release,
    //    and settles via rAF + main.animate with zero offsetWidth reads
    env.dispatchPointer("pointerdown", { clientX: 300, clientY: 120 });
    for (let i = 1; i <= 60; i++) {
      env.dispatchPointer("pointermove", { clientX: 300 - i * 2 - 40, clientY: 122 });
    }
    assert.equal(env.activeRafs.size, 1, "60 pointermove events must coalesce to a single rAF");
    assert.equal(env.main.style.transform, "", "pointermove must not write main.style.transform synchronously");
    env.flushRafs();
    assert.equal(env.main.style.transform, "translate3d(-160px, 0, 0)");

    // Queue another frame and release before it flushes -> pending drag rAF must be cancelled
    env.dispatchPointer("pointermove", { clientX: 140, clientY: 122 });
    assert.equal(env.activeRafs.size, 1);
    env.dispatchPointer("pointerup", { clientX: 140, clientY: 122 });
    assert.ok(env.cancelledRafIds.length >= 1, "pointerup must cancel pending drag rAF");

    assert.deepEqual(navigated, ["/subtitles"]);
    assert.equal(env.counters.offsetWidth, 0, "committed swipe must not read main.offsetWidth");
    const held = "translate3d(240px, 0, 0)";
    assert.equal(env.main.style.transform, held, "the page waits where the next tab slides in from");
    assert.equal(env.main.animations.length, 0, "committed settle animation must wait until the next tab is on screen");
    assert.equal(env.activeRafs.size, 1);

    env.flushRafs();
    assert.equal(env.main.style.transform, held, "still held: the next tab has not rendered yet");
    assert.equal(env.main.animations.length, 0);
    shownIndex = 2;
    env.flushRafs();
    assert.equal(env.main.style.transform, "");
    assert.equal(env.main.animations.length, 1, "committed swipe must trigger main.animate after render frame");
    const commitAnim = env.main.animations[0];
    assert.deepEqual(commitAnim.keyframes, [
      { transform: "translate3d(240px, 0, 0)" },
      { transform: "translate3d(0, 0, 0)" },
    ]);
    assert.deepEqual(commitAnim.options, { duration: 380, easing: TAB_SWIPE_EASE });

    // 2. Starting a new gesture cancels the in-flight WAAPI animation cleanly
    env.dispatchPointer("pointerdown", { clientX: 200, clientY: 120 });
    assert.equal(commitAnim.cancelled, true, "starting a new gesture must cancel any in-flight WAAPI settle animation");

    // 3. Spring-back settle starts main.animate immediately and cancels on unmount
    env.dispatchPointer("pointermove", { clientX: 160, clientY: 122 });
    env.flushRafs();
    env.dispatchPointer("pointerup", { clientX: 160, clientY: 122 });
    assert.equal(env.main.animations.length, 2);
    const springAnim = env.main.animations[1];
    assert.equal(springAnim.cancelled, false);

    // Pending drag rAF is cancelled on detach/unmount
    env.dispatchPointer("pointerdown", { clientX: 200, clientY: 120 });
    env.dispatchPointer("pointermove", { clientX: 160, clientY: 122 });
    assert.equal(env.activeRafs.size, 1);
    detachSwipe();
    assert.equal(env.activeRafs.size, 0, "detach/unmount must cancel any pending drag rAF");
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
    rmEnv.dispatchPointer("pointerdown", { clientX: 300, clientY: 120 });
    rmEnv.dispatchPointer("pointermove", { clientX: 140, clientY: 122 });
    rmEnv.flushRafs();
    rmEnv.dispatchPointer("pointerup", { clientX: 140, clientY: 122 });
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
    assert.equal(desktopEnv.main.listenerCount(), 4, "resizing to narrow viewport must attach the 4 touch listeners");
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
    // 1. Ordinary tap (pointerdown -> pointerup)
    env.dispatchPointer("pointerdown", { clientX: 200, clientY: 200 });
    env.dispatchPointer("pointerup", { clientX: 200, clientY: 200 });
    assert.equal(env.counters.getComputedStyle, 0, "tap must not call getComputedStyle");
    assert.equal(env.counters.querySelector, 0, "tap must not call isModalOpen / document.querySelector");
    assert.equal(env.counters.scrollWidth, 0, "tap must not read scrollWidth");
    assert.equal(env.counters.clientWidth, 0, "tap must not read clientWidth");

    // 2. Vertical scroll (pointerdown -> vertical pointermove -> pointercancel/pointerup)
    env.dispatchPointer("pointerdown", { clientX: 200, clientY: 200 });
    env.dispatchPointer("pointermove", { clientX: 202, clientY: 230 });
    env.dispatchPointer("pointermove", { clientX: 204, clientY: 300 });
    env.dispatchPointer("pointercancel", { clientX: 204, clientY: 300 });
    assert.equal(env.counters.getComputedStyle, 0, "vertical scroll must not call getComputedStyle");
    assert.equal(env.counters.querySelector, 0, "vertical scroll must not call isModalOpen / document.querySelector");
    assert.equal(env.counters.scrollWidth, 0, "vertical scroll must not read scrollWidth");
    assert.equal(env.counters.clientWidth, 0, "vertical scroll must not read clientWidth");

    // 3. Horizontal drag also performs zero getComputedStyle or scrollWidth reads
    env.dispatchPointer("pointerdown", { clientX: 300, clientY: 200 });
    env.dispatchPointer("pointermove", { clientX: 180, clientY: 202 });
    env.flushRafs();
    env.dispatchPointer("pointerup", { clientX: 180, clientY: 202 });
    assert.equal(env.counters.getComputedStyle, 0, "horizontal drag must not call getComputedStyle");
    assert.equal(env.counters.scrollWidth, 0, "horizontal drag must not read scrollWidth");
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
    env.dispatchPointer("pointerdown", { clientX: 300, clientY: 120, target: ignored });
    env.dispatchPointer("pointermove", { clientX: 120, clientY: 122, target: ignored });
    env.dispatchPointer("pointerup", { clientX: 120, clientY: 122, target: ignored });
    assert.equal(navigated.length, 0, "IGNORE_SELECTOR must block tab swipe");

    // 2. Open modal (deferred check on horizontal lock)
    env.setModalOpen(true);
    env.dispatchPointer("pointerdown", { clientX: 300, clientY: 120 });
    env.dispatchPointer("pointermove", { clientX: 120, clientY: 122 });
    env.dispatchPointer("pointerup", { clientX: 120, clientY: 122 });
    assert.equal(navigated.length, 0, "open modal must block horizontal tab swipe");
    env.setModalOpen(false);

    // 3. Closed SwipeRow owns left swipes (dx < 0) but yields right swipes (dx > 0) to previous tab
    const row = new env.FakeElement(env.main);
    row._matchesSelectors.add("[data-swipe-row]");
    env.dispatchPointer("pointerdown", { clientX: 300, clientY: 120, target: row });
    env.dispatchPointer("pointermove", { clientX: 120, clientY: 122, target: row });
    env.dispatchPointer("pointerup", { clientX: 120, clientY: 122, target: row });
    assert.equal(navigated.length, 0, "SwipeRow must keep left swipes");

    env.dispatchPointer("pointerdown", { clientX: 100, clientY: 120, target: row });
    env.dispatchPointer("pointermove", { clientX: 280, clientY: 122, target: row });
    env.flushRafs();
    env.dispatchPointer("pointerup", { clientX: 280, clientY: 122, target: row });
    assert.deepEqual(navigated, ["/"], "SwipeRow must still allow right swipe to previous tab");
    env.flushRafs();

    // 4. Marked horizontal scroller ancestor ([data-horizontal-scroll]) yields cleanly without getComputedStyle
    const strip = new env.FakeElement(env.main);
    strip._matchesSelectors.add("[data-horizontal-scroll]");
    const chip = new env.FakeElement(strip);
    env.dispatchPointer("pointerdown", { clientX: 300, clientY: 120, target: chip });
    env.dispatchPointer("pointermove", { clientX: 120, clientY: 122, target: chip });
    env.dispatchPointer("pointerup", { clientX: 120, clientY: 122, target: chip });
    assert.deepEqual(navigated, ["/"], "[data-horizontal-scroll] container must keep horizontal pan");
    assert.equal(env.counters.getComputedStyle, 0, "horizontal scroller detection must not call getComputedStyle");
  } finally {
    detachSwipe();
    env.restore();
    resetGestureLock();
  }
});

test("useSwipeBack uses Pointer Events with touch-pan-y and rAF coalescing and navigates back on commit", async () => {
  const swipeBackSrc = readSrc("hooks/useSwipeBack.ts");
  assert.doesNotMatch(swipeBackSrc, /document\.addEventListener/, "useSwipeBack must not attach listeners to document");
  assert.doesNotMatch(swipeBackSrc, /passive:\s*false/, "useSwipeBack must not register non-passive touch listeners");
  assert.doesNotMatch(swipeBackSrc, /addEventListener\(\s*["']touch/, "useSwipeBack must use Pointer Events");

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
    assert.equal(page.listenerCount(), 4, "attachSwipeBack must attach 4 pointer listeners to target");
    assert.equal(page.classList.contains("touch-pan-y"), true, "attachSwipeBack must apply touch-pan-y to target");
    for (const entry of page.listenerOptions) {
      assert.ok(entry.type.startsWith("pointer"), `useSwipeBack ${entry.type} must be a pointer event`);
      assert.notEqual(entry.options?.passive, false, `useSwipeBack ${entry.type} must not be non-passive`);
    }

    // Touch away from left edge does not query modal or track
    page.dispatch({ type: "pointerdown", pointerId: 1, pointerType: "touch", isPrimary: true, clientX: 100, clientY: 100 });
    assert.equal(env.counters.querySelector, 0, "non-edge pointerdown must not call isModalOpen");

    // Left-edge horizontal swipe coalesces multiple pointermoves into a single rAF
    page.dispatch({ type: "pointerdown", pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 12, clientY: 150 });
    for (let i = 1; i <= 20; i++) {
      page.dispatch({ type: "pointermove", pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 12 + i * 9, clientY: 152 });
    }
    assert.deepEqual(page.capturedPointerIds, [2], "swipe-back must capture pointer on horizontal lock");
    assert.equal(env.activeRafs.size, 1, "20 pointermoves must coalesce into 1 rAF");
    assert.equal(page.style.transform, "", "pointermove must defer style writes to rAF");

    env.flushRafs();
    assert.equal(page.style.transform, "translate3d(180px, 0, 0)");

    // pointercancel cancels pending rAF and snaps back without calling onBack
    page.dispatch({ type: "pointermove", pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 210, clientY: 152 });
    assert.equal(env.activeRafs.size, 1);
    page.dispatch({ type: "pointercancel", pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 210, clientY: 152 });
    assert.equal(env.activeRafs.size, 0, "pointercancel must cancel pending drag rAF");
    assert.equal(backCalls, 0, "pointercancel must never invoke onBack");
    assert.equal(page.style.transform, "");

    // Left-edge horizontal swipe past commit fraction invokes onBack
    page.dispatch({ type: "pointerdown", pointerId: 3, pointerType: "touch", isPrimary: true, clientX: 12, clientY: 150 });
    page.dispatch({ type: "pointermove", pointerId: 3, pointerType: "touch", isPrimary: true, clientX: 200, clientY: 154 });
    env.flushRafs();
    assert.equal(page.style.transform, "translate3d(188px, 0, 0)");

    page.dispatch({ type: "pointerup", pointerId: 3, pointerType: "touch", isPrimary: true, clientX: 200, clientY: 154 });
    env.flushTimers();
    env.flushRafs();
    assert.equal(backCalls, 1, "left-edge swipe past threshold must invoke onBack");
  } finally {
    detach();
    assert.equal(page.classList.contains("touch-pan-y"), false, "cleanup must remove added touch-pan-y class");
    env.restore();
  }
});
