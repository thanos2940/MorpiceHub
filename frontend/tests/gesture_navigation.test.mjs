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
  assert.match(chat, /import type \{ DrawerHandle \} from "\.\.\/components\/Drawer";/);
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

test("History and New chat sit beside the composer instead of in the header", () => {
  const chat = readSrc("pages/Chat.tsx");
  assert.match(chat, /<NavBar title=\{t\("chat\.title"\)\} scrolled=\{!atTop\} \/>/);
  const sideButtons = chat.match(/<ComposerSideButton label=\{t\("chat\.history"\)\} onClick=\{openHistory\}>/g) ?? [];
  assert.equal(sideButtons.length, 2, "History beside both the landing and the thread composer");
  const newChat = chat.match(/<ComposerSideButton label=\{t\("chat\.newChat"\)\} onClick=\{startNewChat\}>/g) ?? [];
  assert.equal(newChat.length, 2, "New chat beside both composers once there is a chat to leave");
  assert.match(chat, /function ComposerSideButton[\s\S]*h-12 w-12[\s\S]*lg:hidden/);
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
