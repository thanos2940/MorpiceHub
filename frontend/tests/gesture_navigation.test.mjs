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
