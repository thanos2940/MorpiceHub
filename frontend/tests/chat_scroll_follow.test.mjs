import assert from "node:assert/strict";
import fs from "node:fs";
import { after, before, describe, it } from "node:test";
import { createServer } from "vite";

let viteServer;
let chatScrollFollow;

before(async () => {
  viteServer = await createServer({
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });
  chatScrollFollow = await viteServer.ssrLoadModule("/src/utils/chatScrollFollow.ts");
});

after(async () => {
  await viteServer?.close();
});

/**
 * Minimal scroll-container harness mirroring Chat.tsx's deterministic scroll
 * lifecycle (no timed suppression window).
 */
function createChatScrollHarness({ clientHeight = 600, scrollHeight = 600 } = {}) {
  let state = chatScrollFollow.createChatScrollFollowState();
  let scrollTop = 0;
  let hasMessages = false;
  let busy = false;
  let showJumpToLatest = false;
  let atTop = true;
  let smoothScrollCalls = 0;
  let instantPinCalls = 0;

  const maxScrollTop = () => Math.max(0, scrollHeight - clientHeight);
  const clamp = (val) => Math.max(0, Math.min(val, maxScrollTop()));

  const runHandleScroll = () => {
    const res = chatScrollFollow.applyScrollEvent(state, {
      scrollTop,
      scrollHeight,
      clientHeight,
      hasMessages,
    });
    state = res.state;
    atTop = res.atTop;
    showJumpToLatest = res.showJumpToLatest;
    return res;
  };

  const runAutoScrollEffect = () => {
    if (!hasMessages) return;
    if (!state.follow && !state.autoFollow) {
      showJumpToLatest = true;
      return;
    }
    if (state.follow) {
      state = chatScrollFollow.smoothScrollToBottomState(state, scrollTop);
      smoothScrollCalls += 1;
      showJumpToLatest = false;
    } else if (state.autoFollow) {
      if (busy) {
        scrollTop = clamp(scrollHeight);
        state = chatScrollFollow.pinToBottomState(state, scrollTop);
        instantPinCalls += 1;
      } else {
        state = chatScrollFollow.smoothScrollToBottomState(state, scrollTop);
        smoothScrollCalls += 1;
      }
    }
  };

  const runResizeObserver = () => {
    if (!hasMessages) return;
    if (state.autoFollow) {
      scrollTop = clamp(scrollHeight);
      state = chatScrollFollow.pinToBottomState(state, scrollTop);
      instantPinCalls += 1;
    }
  };

  return {
    get state() {
      return state;
    },
    get scrollTop() {
      return scrollTop;
    },
    get showJumpToLatest() {
      return showJumpToLatest;
    },
    get atTop() {
      return atTop;
    },
    get smoothScrollCalls() {
      return smoothScrollCalls;
    },
    get instantPinCalls() {
      return instantPinCalls;
    },
    setBusy(nextBusy) {
      busy = nextBusy;
    },
    setHasMessages(next) {
      hasMessages = next;
    },
    // Simulate a 64ms streaming flush growing scrollHeight
    streamFlush(deltaHeight) {
      hasMessages = true;
      busy = true;
      scrollHeight += deltaHeight;
      runAutoScrollEffect();
    },
    // Simulate user scrolling to a target scrollTop
    userScrollTo(nextScrollTop) {
      scrollTop = clamp(nextScrollTop);
      return runHandleScroll();
    },
    // Simulate browser clamping scrollTop when clientHeight grows (e.g. keyboard closes)
    resizeContainer(nextClientHeight) {
      clientHeight = nextClientHeight;
      scrollTop = clamp(scrollTop);
      runHandleScroll();
      runResizeObserver();
    },
    // Simulate tapping jump-to-latest
    jumpToLatest() {
      state = chatScrollFollow.jumpToLatestState(state, scrollTop);
      smoothScrollCalls += 1;
      showJumpToLatest = false;
    },
    // Simulate smooth scroll animation stepping toward bottom
    stepSmoothScrollTo(nextScrollTop) {
      scrollTop = clamp(nextScrollTop);
      return runHandleScroll();
    },
    // Simulate resetChatLocal
    resetChatLocal() {
      hasMessages = false;
      busy = false;
      showJumpToLatest = false;
      state = chatScrollFollow.resetThreadScrollState();
      scrollHeight = clientHeight;
      scrollTop = 0;
    },
    // Simulate openConversation
    openConversation(newScrollHeight) {
      busy = false;
      showJumpToLatest = false;
      state = chatScrollFollow.openConversationScrollState();
      hasMessages = true;
      scrollHeight = newScrollHeight;
      runAutoScrollEffect();
    },
    // Simulate tab return layout effect restoration
    tabReturn({ newScrollHeight = scrollHeight } = {}) {
      scrollHeight = newScrollHeight;
      const restore = chatScrollFollow.resolveTabReturnScroll(state, {
        hasMessages,
        scrollHeight,
      });
      scrollTop = clamp(restore.targetScrollTop);
      state = chatScrollFollow.syncTabReturnScrollState(state, {
        restoredScrollTop: scrollTop,
        pinnedToBottom: restore.pinnedToBottom,
      });
    },
  };
}

describe("chatScrollFollow pure state transitions", () => {
  it("disengages autoFollow immediately on upward scroll during 64ms streaming flushes", () => {
    const h = createChatScrollHarness({ clientHeight: 600, scrollHeight: 1200 });
    h.setHasMessages(true);
    h.setBusy(true);

    // Rapid 64ms streaming flushes pin cleanly to bottom
    h.streamFlush(80);
    h.streamFlush(80);
    h.streamFlush(80);
    assert.equal(h.state.autoFollow, true);
    assert.equal(h.scrollTop, 840); // 1440 - 600
    assert.equal(h.state.lastScrollTop, 840);
    const pinsBeforeScroll = h.instantPinCalls;

    // User scrolls up by 24px right after a flush (no timed lockout!)
    h.userScrollTo(816);
    assert.equal(h.state.autoFollow, false, "upward scroll must immediately disengage autoFollow");
    assert.equal(h.scrollTop, 816);

    // Subsequent 64ms streaming flushes must NOT snap scrollTop back to bottom
    h.streamFlush(80);
    h.streamFlush(80);
    h.streamFlush(80);
    assert.equal(h.state.autoFollow, false);
    assert.equal(h.scrollTop, 816, "streaming flushes must not fight user scroll position");
    assert.equal(h.instantPinCalls, pinsBeforeScroll);
    assert.equal(h.showJumpToLatest, true, "jump-to-latest should appear when new content arrives while scrolled up");
  });

  it("keeps autoFollow engaged during browser resize clamping at the bottom", () => {
    // Soft keyboard open -> smaller clientHeight (400), pinned at bottom (scrollTop = 1000)
    const h = createChatScrollHarness({ clientHeight: 400, scrollHeight: 1400 });
    h.streamFlush(0);
    assert.equal(h.scrollTop, 1000);
    assert.equal(h.state.autoFollow, true);

    // Keyboard closes -> clientHeight grows to 600, browser clamps scrollTop from 1000 -> 800
    // Even though scrollTop dropped by 200px, distance from bottom is 0px (<= 8px).
    h.resizeContainer(600);
    assert.equal(h.scrollTop, 800);
    assert.equal(h.state.autoFollow, true, "resize clamping at bottom must not disengage autoFollow");
    assert.equal(h.state.lastScrollTop, 800);
    assert.equal(h.showJumpToLatest, false);

    // Next streaming flush still pins to bottom
    h.streamFlush(100);
    assert.equal(h.scrollTop, 900);
    assert.equal(h.state.autoFollow, true);
  });

  it("re-engages autoFollow only when not scrolling up and within 48px of bottom", () => {
    let state = chatScrollFollow.createChatScrollFollowState();
    state = chatScrollFollow.pinToBottomState(state, 1000);

    // Scroll up 200px (distance = 200 > 8) -> disengages
    let res = chatScrollFollow.applyScrollEvent(state, {
      scrollTop: 800,
      scrollHeight: 1600,
      clientHeight: 600,
      hasMessages: true,
    });
    state = res.state;
    assert.equal(state.autoFollow, false);
    assert.equal(res.showJumpToLatest, true);

    // Scroll down to 100px from bottom -> still disengaged
    res = chatScrollFollow.applyScrollEvent(state, {
      scrollTop: 900,
      scrollHeight: 1600,
      clientHeight: 600,
      hasMessages: true,
    });
    state = res.state;
    assert.equal(state.autoFollow, false);
    assert.equal(res.showJumpToLatest, false);

    // Scroll down to 48px from bottom -> re-engages autoFollow
    res = chatScrollFollow.applyScrollEvent(state, {
      scrollTop: 952,
      scrollHeight: 1600,
      clientHeight: 600,
      hasMessages: true,
    });
    state = res.state;
    assert.equal(state.autoFollow, true);
    assert.equal(res.showJumpToLatest, false);

    // Small upward scroll within 48px (distance = 30 > 8) -> disengages, does NOT re-engage
    res = chatScrollFollow.applyScrollEvent(state, {
      scrollTop: 970,
      scrollHeight: 1600,
      clientHeight: 600,
      hasMessages: true,
    });
    state = res.state;
    assert.equal(state.autoFollow, true);

    res = chatScrollFollow.applyScrollEvent(state, {
      scrollTop: 955, // dropped 15px, distance = 45px (> 8px, <= 48px)
      scrollHeight: 1600,
      clientHeight: 600,
      hasMessages: true,
    });
    state = res.state;
    assert.equal(state.autoFollow, false, "upward scroll at distance 45px must disengage autoFollow");
  });

  it("handles mid-stream jumpToLatest without re-showing button during smooth scroll or next flush", () => {
    const h = createChatScrollHarness({ clientHeight: 600, scrollHeight: 1600 });
    h.streamFlush(100); // scrollHeight = 1700, scrollTop = 1100
    h.userScrollTo(400); // scrolled far up (distance = 700 > 160)
    assert.equal(h.state.autoFollow, false);
    assert.equal(h.showJumpToLatest, true);

    // Tap jumpToLatest mid-stream
    h.jumpToLatest();
    assert.equal(h.state.autoFollow, true);
    assert.equal(h.state.nearBottom, true);
    assert.equal(h.state.follow, false);
    assert.equal(h.state.lastScrollTop, 400);
    assert.equal(h.showJumpToLatest, false);

    // Smooth scroll frames progress downward; distance is still > 160 mid-animation
    // but showJumpToLatest must stay false because autoFollow is true.
    h.stepSmoothScrollTo(650);
    assert.equal(h.state.autoFollow, true);
    assert.equal(h.showJumpToLatest, false);

    // Next 64ms flush arrives mid-stream -> pins to bottom cleanly and keeps button hidden
    h.streamFlush(90);
    assert.equal(h.state.autoFollow, true);
    assert.equal(h.scrollTop, 1190); // 1790 - 600
    assert.equal(h.showJumpToLatest, false);
  });

  it("resets stale scroll-follow state on resetChatLocal and openConversation", () => {
    const h = createChatScrollHarness({ clientHeight: 600, scrollHeight: 1800 });
    h.streamFlush(0);
    h.userScrollTo(200);
    assert.equal(h.state.autoFollow, false);
    assert.equal(h.showJumpToLatest, true);

    // Opening a saved conversation must reset autoFollow and scroll to latest
    h.openConversation(1500);
    assert.equal(h.state.autoFollow, true);
    assert.equal(h.state.nearBottom, true);
    assert.equal(h.state.follow, false);
    assert.equal(h.showJumpToLatest, false);

    // Scroll up again, then resetChatLocal
    h.stepSmoothScrollTo(900);
    h.userScrollTo(300);
    assert.equal(h.state.autoFollow, false);
    assert.equal(h.showJumpToLatest, true);

    h.resetChatLocal();
    assert.deepEqual(h.state, {
      autoFollow: true,
      nearBottom: true,
      follow: false,
      lastScrollTop: 0,
      savedScrollTop: 0,
    });
    assert.equal(h.showJumpToLatest, false);
  });

  it("syncs lastScrollTop and autoFollow after tab-return scroll restoration", () => {
    const h = createChatScrollHarness({ clientHeight: 600, scrollHeight: 1400 });
    h.streamFlush(0); // pinned at 800, autoFollow = true

    // Switch tab away while streaming continues in background (scrollHeight grows to 2000)
    // Return to tab -> pins to new bottom (1400) and syncs lastScrollTop = 1400
    h.tabReturn({ newScrollHeight: 2000 });
    assert.equal(h.scrollTop, 1400);
    assert.equal(h.state.autoFollow, true);
    assert.equal(h.state.lastScrollTop, 1400);

    // Immediate small upward scroll (1400 -> 1360) must disengage autoFollow right away
    h.userScrollTo(1360);
    assert.equal(h.state.autoFollow, false);

    // Now test tab-return when scrolled up mid-thread (savedScrollTop = 500, autoFollow = false)
    h.userScrollTo(500);
    assert.equal(h.state.autoFollow, false);
    assert.equal(h.state.nearBottom, false);
    assert.equal(h.state.savedScrollTop, 500);

    // Return to tab -> restores 500, preserves autoFollow = false, syncs lastScrollTop = 500
    h.tabReturn({ newScrollHeight: 2200 });
    assert.equal(h.scrollTop, 500);
    assert.equal(h.state.autoFollow, false);
    assert.equal(h.state.lastScrollTop, 500);
    assert.equal(h.state.savedScrollTop, 500);
  });

  it("preserves scroll position when prepending earlier messages without re-enabling autoFollow", () => {
    let state = chatScrollFollow.createChatScrollFollowState();
    state = chatScrollFollow.pinToBottomState(state, 1000);

    // User scrolls up to top of the transcript (distance = 1000 > 8)
    const scrolled = chatScrollFollow.applyScrollEvent(state, {
      scrollTop: 20,
      scrollHeight: 1600,
      clientHeight: 600,
      hasMessages: true,
    });
    state = scrolled.state;
    assert.equal(state.autoFollow, false);

    // Prepend an earlier page that adds 1400px above the viewport (scrollHeight 1600 -> 3000)
    const anchor = { prevScrollHeight: 1600, prevScrollTop: 20 };
    const nextScrollTop = chatScrollFollow.resolvePrependScrollTop(anchor, 3000);
    assert.equal(nextScrollTop, 1420);

    state = chatScrollFollow.syncPrependScrollState(state, nextScrollTop);
    assert.equal(state.autoFollow, false, "prepending older messages must not re-enable autoFollow");
    assert.equal(state.nearBottom, false);
    assert.equal(state.follow, false);
    assert.equal(state.lastScrollTop, 1420);
    assert.equal(state.savedScrollTop, 1420);

    // Browser fires scroll event at the anchored scrollTop -> still stays disengaged
    const afterRestore = chatScrollFollow.applyScrollEvent(state, {
      scrollTop: 1420,
      scrollHeight: 3000,
      clientHeight: 600,
      hasMessages: true,
    });
    assert.equal(afterRestore.state.autoFollow, false);
    assert.equal(afterRestore.showJumpToLatest, true);
  });
});

describe("Chat.tsx deterministic scroll-follow wiring", () => {
  it("removes programmaticScrollUntilRef and wires chatScrollFollow helpers", () => {
    const src = fs.readFileSync(new URL("../src/pages/Chat.tsx", import.meta.url), "utf-8");

    assert.doesNotMatch(
      src,
      /\bprogrammaticScrollUntilRef\b/,
      "Chat.tsx must not use timed programmaticScrollUntilRef suppression",
    );
    assert.match(
      src,
      /from "\.\.\/utils\/chatScrollFollow"/,
      "Chat.tsx must import helpers from ../utils/chatScrollFollow",
    );
    assert.match(src, /\bapplyScrollEvent\(/);
    assert.match(src, /\bpinToBottomState\(/);
    assert.match(src, /\bsmoothScrollToBottomState\(/);
    assert.match(src, /\bjumpToLatestState\(/);
    assert.match(src, /\bresetThreadScrollState\(/);
    assert.match(src, /\bopenConversationScrollState\(/);
    assert.match(src, /\bresolvePrependScrollTop\(/);
    assert.match(src, /\bsyncPrependScrollState\(/);
    assert.match(src, /\bresolveTabReturnScroll\(/);
    assert.match(src, /\bsyncTabReturnScrollState\(/);
  });
});
