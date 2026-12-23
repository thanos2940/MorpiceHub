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

test("Chat pre-warms ChatHistorySheet on idle, replays pending drags on ref attach, and supports peeking in fallback", () => {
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

  // 2. Pending drag offset tracking and replay on ref attachment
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

  // 3. Fallback receives ref and peeking, and ChatHistorySheet uses attachHistoryDrawer
  assert.match(
    chat,
    /<ChatHistorySheetFallback\s+ref=\{attachHistoryDrawer\}\s+open=\{showHistory\}\s+peeking=\{historyPeeking\}\s+onClose=\{closeHistory\}\s*\/>/,
    "Suspense fallback must pass ref={attachHistoryDrawer} and peeking={historyPeeking} to ChatHistorySheetFallback",
  );
  assert.match(
    chat,
    /<ChatHistorySheet\s+ref=\{attachHistoryDrawer\}\s+open=\{showHistory\}\s+peeking=\{historyPeeking\}/,
    "ChatHistorySheet must attach its ref via attachHistoryDrawer",
  );

  // 4. ChatHistorySheetFallback is forwardRef, peekable, and drives transform/scrim without importing Drawer/useModalDialog
  assert.match(
    chat,
    /const ChatHistorySheetFallback = forwardRef<\s*DrawerHandle,[\s\S]*?function ChatHistorySheetFallback\(\{ open, peeking = false, onClose \}, ref\)/,
    "ChatHistorySheetFallback must use forwardRef<DrawerHandle, ...> and accept peeking",
  );
  assert.match(
    chat,
    /function ChatHistorySheetFallback[\s\S]*?const present = open \|\| peeking;[\s\S]*?useImperativeHandle\([\s\S]*?dragTo:[\s\S]*?translate3d\([\s\S]*?scrim\.style\.opacity/,
    "ChatHistorySheetFallback must render when open || peeking and drive panel translate3d and scrim opacity via dragTo",
  );
  assert.doesNotMatch(
    chat,
    /^\s*import\s+(?!type\b)[^;]*from\s+["']\.\.\/components\/Drawer["']/m,
    "Chat.tsx must not statically import Drawer runtime",
  );
  assert.doesNotMatch(
    chat,
    /^\s*import\s+(?!type\b)[^;]*from\s+["']\.\.\/hooks\/useModalDialog["']/m,
    "Chat.tsx must not statically import useModalDialog runtime",
  );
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
