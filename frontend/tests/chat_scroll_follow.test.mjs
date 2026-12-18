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
  let smoothScrolling = false;
  let pendingScrollUi = null;
  let uiCommitCount = 0;

  const maxScrollTop = () => Math.max(0, scrollHeight - clientHeight);
  const clamp = (val) => Math.max(0, Math.min(val, maxScrollTop()));
  const distanceFromBottom = () => Math.max(0, scrollHeight - scrollTop - clientHeight);

  const cancelPendingScrollUi = () => {
    pendingScrollUi = null;
  };

  const scheduleScrollUiSync = (nextUi) => {
    pendingScrollUi = nextUi;
  };

  const flushScrollUiRaf = () => {
    if (!pendingScrollUi) return false;
    const pending = pendingScrollUi;
    pendingScrollUi = null;
    atTop = pending.atTop;
    showJumpToLatest = pending.showJumpToLatest;
    uiCommitCount += 1;
    return true;
  };

  const runHandleScroll = ({ flushUiRaf = true } = {}) => {
    const res = chatScrollFollow.applyScrollEvent(state, {
      scrollTop,
      scrollHeight,
      clientHeight,
      hasMessages,
    });
    state = res.state;
    if (!res.state.autoFollow || res.distance <= chatScrollFollow.RESIZE_CLAMP_BOTTOM_PX) {
      smoothScrolling = false;
    }
    scheduleScrollUiSync({
      atTop: res.atTop,
      showJumpToLatest: res.showJumpToLatest,
    });
    if (flushUiRaf) {
      flushScrollUiRaf();
    }
    return res;
  };

  const runAutoScrollEffect = () => {
    if (!hasMessages) return;
    if (!state.follow && !state.autoFollow) {
      if (pendingScrollUi) {
        pendingScrollUi = { ...pendingScrollUi, showJumpToLatest: true };
      }
      showJumpToLatest = true;
      return;
    }
    if (state.follow) {
      cancelPendingScrollUi();
      state = chatScrollFollow.smoothScrollToBottomState(state, scrollTop);
      smoothScrolling = distanceFromBottom() > chatScrollFollow.RESIZE_CLAMP_BOTTOM_PX;
      smoothScrollCalls += 1;
      showJumpToLatest = false;
    } else if (state.autoFollow) {
      const live = chatScrollFollow.applyScrollEvent(state, {
        scrollTop,
        scrollHeight,
        clientHeight,
        hasMessages,
      });
      state = live.state;
      if (!live.state.autoFollow) {
        smoothScrolling = false;
        scheduleScrollUiSync({
          atTop: live.atTop,
          showJumpToLatest: true,
        });
        return;
      }
      smoothScrolling = false;
      scrollTop = clamp(scrollHeight);
      state = chatScrollFollow.pinToBottomState(state, scrollTop);
      instantPinCalls += 1;
    }
  };

  const runResizeObserver = () => {
    if (!hasMessages || !state.autoFollow) return;
    const res = chatScrollFollow.evaluateResizePin(
      state,
      {
        scrollTop,
        scrollHeight,
        clientHeight,
        hasMessages,
      },
      { smoothScrolling },
    );
    state = res.state;
    if (res.disengaged || res.reachedBottom) {
      smoothScrolling = false;
    }
    if (res.disengaged) {
      scheduleScrollUiSync({
        atTop: res.atTop,
        showJumpToLatest: res.showJumpToLatest,
      });
      return;
    }
    if (res.shouldPin) {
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
    get smoothScrolling() {
      return smoothScrolling;
    },
    get hasPendingScrollUi() {
      return pendingScrollUi !== null;
    },
    get uiCommitCount() {
      return uiCommitCount;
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
    // Simulate stream completion (`busy` flipping from true -> false)
    finishStream() {
      busy = false;
      runAutoScrollEffect();
    },
    // Simulate post-stream useSmoothReveal word growth firing ResizeObserver
    revealWordGrowth(deltaHeight) {
      scrollHeight += deltaHeight;
      runResizeObserver();
    },
    // Simulate ResizeObserver firing (optionally with content growth)
    triggerResizeObserver(deltaHeight = 0) {
      scrollHeight += deltaHeight;
      runResizeObserver();
    },
    // Simulate explicit user-initiated follow (sending a message / option tap)
    requestFollow(deltaHeight = 0) {
      hasMessages = true;
      state = chatScrollFollow.requestFollowState(state);
      scrollHeight += deltaHeight;
      runAutoScrollEffect();
    },
    // Simulate DOM scrollTop changing before handleScroll has run
    rawScrollTo(nextScrollTop) {
      scrollTop = clamp(nextScrollTop);
    },
    // Simulate user scrolling to a target scrollTop
    userScrollTo(nextScrollTop, options) {
      scrollTop = clamp(nextScrollTop);
      return runHandleScroll(options);
    },
    // Flush deferred requestAnimationFrame UI updates (atTop / showJumpToLatest)
    flushScrollUiRaf() {
      return flushScrollUiRaf();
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
      cancelPendingScrollUi();
      state = chatScrollFollow.jumpToLatestState(state, scrollTop);
      smoothScrolling = distanceFromBottom() > chatScrollFollow.RESIZE_CLAMP_BOTTOM_PX;
      smoothScrollCalls += 1;
      showJumpToLatest = false;
    },
    // Simulate smooth scroll animation stepping toward bottom
    stepSmoothScrollTo(nextScrollTop, options) {
      scrollTop = clamp(nextScrollTop);
      return runHandleScroll(options);
    },
    // Simulate browser scrollend event completing a smooth scroll
    finishSmoothScroll() {
      if (!smoothScrolling) return;
      smoothScrolling = false;
      if (!hasMessages) return;
      const res = chatScrollFollow.evaluateResizePin(
        state,
        {
          scrollTop,
          scrollHeight,
          clientHeight,
          hasMessages,
        },
        { smoothScrolling: false },
      );
      state = res.state;
      if (res.shouldPin && !res.reachedBottom) {
        scrollTop = clamp(scrollHeight);
        state = chatScrollFollow.pinToBottomState(state, scrollTop);
        instantPinCalls += 1;
      }
    },
    // Simulate resetChatLocal
    resetChatLocal() {
      cancelPendingScrollUi();
      smoothScrolling = false;
      hasMessages = false;
      busy = false;
      showJumpToLatest = false;
      state = chatScrollFollow.resetThreadScrollState();
      scrollHeight = clientHeight;
      scrollTop = 0;
    },
    // Simulate openConversation
    openConversation(newScrollHeight) {
      cancelPendingScrollUi();
      smoothScrolling = false;
      busy = false;
      showJumpToLatest = false;
      state = chatScrollFollow.openConversationScrollState();
      hasMessages = true;
      scrollHeight = newScrollHeight;
      runAutoScrollEffect();
    },
    // Simulate tab return layout effect restoration
    tabReturn({ newScrollHeight = scrollHeight } = {}) {
      smoothScrolling = false;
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

  it("disengages autoFollow synchronously before deferred UI rAF and ResizeObserver can pin", () => {
    const h = createChatScrollHarness({ clientHeight: 600, scrollHeight: 1400 });
    h.streamFlush(100); // scrollHeight = 1500, scrollTop = 900
    const pinsBeforeScroll = h.instantPinCalls;

    // User scrolls upward; handleScroll updates ref state synchronously while
    // deferring React UI state updates (atTop / showJumpToLatest) to rAF.
    h.userScrollTo(720, { flushUiRaf: false });
    assert.equal(h.state.autoFollow, false, "autoFollow must disengage synchronously");
    assert.equal(h.state.lastScrollTop, 720);
    assert.equal(h.hasPendingScrollUi, true);
    assert.equal(h.uiCommitCount, 0, "UI state updates must remain deferred until rAF");

    // ResizeObserver fires in the same frame before the UI rAF runs.
    h.triggerResizeObserver(36);
    assert.equal(h.scrollTop, 720, "ResizeObserver must not yank reader back to bottom");
    assert.equal(h.state.autoFollow, false);
    assert.equal(h.state.lastScrollTop, 720, "lastScrollTop must not be overwritten");
    assert.equal(h.instantPinCalls, pinsBeforeScroll);

    // Additional upward scroll events in the same frame coalesce into one UI rAF.
    h.userScrollTo(680, { flushUiRaf: false });
    assert.equal(h.state.lastScrollTop, 680);
    assert.equal(h.uiCommitCount, 0);

    h.flushScrollUiRaf();
    assert.equal(h.uiCommitCount, 1, "multiple scroll events in one frame must coalesce into 1 UI commit");
    assert.equal(h.showJumpToLatest, true);
    assert.equal(h.atTop, false);
  });

  it("guards ResizeObserver against upward scroll even when ResizeObserver fires before handleScroll", () => {
    const h = createChatScrollHarness({ clientHeight: 600, scrollHeight: 1400 });
    h.streamFlush(100); // scrollHeight = 1500, scrollTop = 900
    const pinsBeforeScroll = h.instantPinCalls;

    // Scroll position moves up by 200px (> 3px threshold, distance > 8px)
    // and ResizeObserver runs before handleScroll has fired.
    h.rawScrollTo(700);
    h.triggerResizeObserver(40); // scrollHeight = 1540, distance = 240 > 160

    assert.equal(h.state.autoFollow, false, "ResizeObserver live check must disengage autoFollow");
    assert.equal(h.scrollTop, 700, "ResizeObserver must not pin after live upward scroll");
    assert.equal(h.state.lastScrollTop, 700, "pinToBottomState must not overwrite lastScrollTop");
    assert.equal(h.instantPinCalls, pinsBeforeScroll);

    h.flushScrollUiRaf();
    assert.equal(h.showJumpToLatest, true);
  });

  it("keeps stream-end pinning instant without smooth scroll collision during post-stream word reveal", () => {
    const h = createChatScrollHarness({ clientHeight: 600, scrollHeight: 1200 });
    h.streamFlush(100); // scrollHeight = 1300, scrollTop = 700
    h.streamFlush(100); // scrollHeight = 1400, scrollTop = 800
    assert.equal(h.smoothScrollCalls, 0);

    // Stream ends (`busy` flips true -> false) while autoFollow is already true.
    h.finishStream();
    assert.equal(h.smoothScrollCalls, 0, "stream completion must not start a smooth scroll while autoFollow is active");
    assert.equal(h.state.autoFollow, true);
    assert.equal(h.scrollTop, 800);

    // useSmoothReveal continues revealing buffered words for up to 0.9s after stream end.
    h.revealWordGrowth(28);
    assert.equal(h.scrollTop, 828);
    assert.equal(h.smoothScrollCalls, 0);
    h.revealWordGrowth(28);
    assert.equal(h.scrollTop, 856);
    assert.equal(h.smoothScrollCalls, 0);

    // Reader scrolls up during post-stream reveal -> stays put immediately.
    const pinsBeforeScroll = h.instantPinCalls;
    h.userScrollTo(650, { flushUiRaf: false });
    h.revealWordGrowth(32);
    h.revealWordGrowth(32);
    assert.equal(h.state.autoFollow, false);
    assert.equal(h.scrollTop, 650, "post-stream word reveal must not yank upward-scrolling reader");
    assert.equal(h.state.lastScrollTop, 650);
    assert.equal(h.instantPinCalls, pinsBeforeScroll);
    h.flushScrollUiRaf();
    assert.equal(h.showJumpToLatest, true);
  });

  it("prevents ResizeObserver from cancelling active jumpToLatest and follow smooth scrolls", () => {
    const h = createChatScrollHarness({ clientHeight: 600, scrollHeight: 1700 });
    h.streamFlush(0); // scrollTop = 1100
    h.userScrollTo(400); // scrolled far up
    assert.equal(h.state.autoFollow, false);

    // User taps jumpToLatest -> smooth scroll starts.
    const pinsBeforeJump = h.instantPinCalls;
    const smoothCallsBeforeJump = h.smoothScrollCalls;
    h.jumpToLatest();
    assert.equal(h.smoothScrollCalls, smoothCallsBeforeJump + 1);
    assert.equal(h.smoothScrolling, true);

    // ResizeObserver fires while smooth scroll is in flight -> must NOT instant-pin.
    h.triggerResizeObserver(30); // scrollHeight = 1730
    assert.equal(h.instantPinCalls, pinsBeforeJump, "ResizeObserver must not cancel active smooth scroll");
    assert.equal(h.scrollTop, 400);

    // Smooth scroll progresses downward; ResizeObserver still does not interrupt it.
    h.stepSmoothScrollTo(800);
    h.triggerResizeObserver(20); // scrollHeight = 1750
    assert.equal(h.instantPinCalls, pinsBeforeJump);
    assert.equal(h.scrollTop, 800);

    // Smooth scroll reaches bottom -> smoothScrolling clears and subsequent growth pins normally.
    h.stepSmoothScrollTo(1150);
    assert.equal(h.smoothScrolling, false);
    h.triggerResizeObserver(24); // scrollHeight = 1774
    assert.equal(h.scrollTop, 1174);
    assert.equal(h.instantPinCalls, pinsBeforeJump + 1);

    // Explicit follow (sending a message from scrolled-up position) also uses smooth scroll
    // and is protected from ResizeObserver until completion or upward interruption.
    h.userScrollTo(300);
    const pinsBeforeFollow = h.instantPinCalls;
    const smoothCallsBeforeFollow = h.smoothScrollCalls;
    h.requestFollow(120); // scrollHeight = 1894
    assert.equal(h.smoothScrollCalls, smoothCallsBeforeFollow + 1);
    assert.equal(h.smoothScrolling, true);
    h.triggerResizeObserver(24); // scrollHeight = 1918
    assert.equal(h.instantPinCalls, pinsBeforeFollow);
    assert.equal(h.scrollTop, 300);

    // User scrolls up mid-smooth-scroll -> interrupts smooth scroll and disengages autoFollow.
    h.stepSmoothScrollTo(600);
    h.userScrollTo(550);
    assert.equal(h.state.autoFollow, false);
    assert.equal(h.smoothScrolling, false);
    h.triggerResizeObserver(24);
    assert.equal(h.scrollTop, 550);
    assert.equal(h.instantPinCalls, pinsBeforeFollow);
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
    assert.match(src, /\bevaluateResizePin\(/);
    assert.match(src, /\bpinToBottomState\(/);
    assert.match(src, /\bsmoothScrollToBottomState\(/);
    assert.match(src, /\bjumpToLatestState\(/);
    assert.match(src, /\bresetThreadScrollState\(/);
    assert.match(src, /\bopenConversationScrollState\(/);
    assert.match(src, /\bresolvePrependScrollTop\(/);
    assert.match(src, /\bsyncPrependScrollState\(/);
    assert.match(src, /\bresolveTabReturnScroll\(/);
    assert.match(src, /\bsyncTabReturnScrollState\(/);

    // handleScroll must update scrollFollowRef.current synchronously rather than deferring
    // applyScrollEvent inside requestAnimationFrame.
    const handleScrollMatch = src.match(/const handleScroll = useCallback\(\(\) => \{[\s\S]*?\}, \[[^\]]*\]\);/);
    assert.ok(handleScrollMatch, "handleScroll callback must exist in Chat.tsx");
    assert.doesNotMatch(
      handleScrollMatch[0],
      /\brequestAnimationFrame\(/,
      "handleScroll must update scrollFollowRef synchronously and coalesce UI state via scheduleScrollUiSync",
    );
    assert.match(handleScrollMatch[0], /\bapplyScrollEvent\(/);
    assert.match(handleScrollMatch[0], /scrollFollowRef\.current = result\.state;/);
  });
});
