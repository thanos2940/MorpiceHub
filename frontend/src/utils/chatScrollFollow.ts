export interface ChatScrollFollowState {
  autoFollow: boolean;
  nearBottom: boolean;
  follow: boolean;
  lastScrollTop: number;
  savedScrollTop: number;
}

export interface ScrollEventMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  hasMessages: boolean;
}

export interface ScrollEventResult {
  state: ChatScrollFollowState;
  distance: number;
  scrolledUp: boolean;
  atTop: boolean;
  showJumpToLatest: boolean;
}

export interface TabReturnScrollTarget {
  targetScrollTop: number;
  pinnedToBottom: boolean;
}

export interface PrependScrollAnchor {
  prevScrollHeight: number;
  prevScrollTop: number;
}

export interface ResizePinResult {
  state: ChatScrollFollowState;
  shouldPin: boolean;
  disengaged: boolean;
  reachedBottom: boolean;
  atTop: boolean;
  showJumpToLatest: boolean;
}

export const SCROLL_UP_THRESHOLD_PX = 3;
export const RESIZE_CLAMP_BOTTOM_PX = 8;
export const REENGAGE_BOTTOM_PX = 48;
export const NEAR_BOTTOM_PX = 120;
export const JUMP_TO_LATEST_DISTANCE_PX = 160;
export const AT_TOP_THRESHOLD_PX = 4;

export function createChatScrollFollowState(): ChatScrollFollowState {
  return {
    autoFollow: true,
    nearBottom: true,
    follow: false,
    lastScrollTop: 0,
    savedScrollTop: 0,
  };
}

/**
 * Pure transition for scroll events without timed suppression windows.
 *
 * - Disengages `autoFollow` when scrolling upward by more than 3px while more
 *   than 8px away from the bottom (browser resize clamping when a keyboard or
 *   attachment preview closes keeps the viewport at distance <= 8px).
 * - Re-engages `autoFollow` when not scrolling upward and within 48px of the
 *   bottom.
 */
export function applyScrollEvent(
  state: ChatScrollFollowState,
  metrics: ScrollEventMetrics,
): ScrollEventResult {
  const { scrollTop, scrollHeight, clientHeight, hasMessages } = metrics;
  const distance = Math.max(0, scrollHeight - scrollTop - clientHeight);
  const scrolledUp = scrollTop < state.lastScrollTop - SCROLL_UP_THRESHOLD_PX;

  let autoFollow = state.autoFollow;
  if (scrolledUp && distance > RESIZE_CLAMP_BOTTOM_PX) {
    autoFollow = false;
  } else if (!scrolledUp && distance <= REENGAGE_BOTTOM_PX) {
    autoFollow = true;
  }

  const nearBottom = autoFollow || distance < NEAR_BOTTOM_PX;
  const atTop = scrollTop < AT_TOP_THRESHOLD_PX;
  const showJumpToLatest =
    !autoFollow && distance > JUMP_TO_LATEST_DISTANCE_PX && hasMessages;

  return {
    state: {
      ...state,
      autoFollow,
      nearBottom,
      lastScrollTop: scrollTop,
      savedScrollTop: scrollTop,
    },
    distance,
    scrolledUp,
    atTop,
    showJumpToLatest,
  };
}

/**
 * Guard a ResizeObserver bottom pin against live scroll metrics.
 *
 * - Never pins when `autoFollow` is already false.
 * - Evaluates live `scrollTop` via `applyScrollEvent` first so an upward scroll
 *   disengages `autoFollow` even if `ResizeObserver` fires before `handleScroll`
 *   or its deferred animation frame.
 * - Preserves browser resize-clamping tolerance (`RESIZE_CLAMP_BOTTOM_PX`) so
 *   soft keyboard open/close events remain pinned.
 * - Prevents `ResizeObserver` from cancelling an active explicit smooth scroll
 *   with an instant pin.
 */
export function evaluateResizePin(
  state: ChatScrollFollowState,
  metrics: ScrollEventMetrics,
  options: { smoothScrolling?: boolean } = {},
): ResizePinResult {
  if (!state.autoFollow) {
    const distance = Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
    return {
      state,
      shouldPin: false,
      disengaged: false,
      reachedBottom: distance <= RESIZE_CLAMP_BOTTOM_PX,
      atTop: metrics.scrollTop < AT_TOP_THRESHOLD_PX,
      showJumpToLatest: distance > JUMP_TO_LATEST_DISTANCE_PX && metrics.hasMessages,
    };
  }

  const live = applyScrollEvent(state, metrics);
  const reachedBottom = live.distance <= RESIZE_CLAMP_BOTTOM_PX;
  const disengaged = !live.state.autoFollow;
  const smoothStillActive = Boolean(options.smoothScrolling) && !reachedBottom && !disengaged;

  return {
    state: live.state,
    shouldPin: live.state.autoFollow && !smoothStillActive,
    disengaged,
    reachedBottom,
    atTop: live.atTop,
    showJumpToLatest: live.showJumpToLatest,
  };
}

/**
 * Sync state immediately after an instant programmatic bottom pin
 * (`el.scrollTop = el.scrollHeight`).
 */
export function pinToBottomState(
  state: ChatScrollFollowState,
  scrollTop: number,
): ChatScrollFollowState {
  return {
    ...state,
    autoFollow: true,
    nearBottom: true,
    follow: false,
    lastScrollTop: scrollTop,
    savedScrollTop: scrollTop,
  };
}

/**
 * Sync state when initiating a smooth programmatic scroll to the bottom.
 */
export function smoothScrollToBottomState(
  state: ChatScrollFollowState,
  currentScrollTop: number,
): ChatScrollFollowState {
  return {
    ...state,
    autoFollow: true,
    nearBottom: true,
    follow: false,
    lastScrollTop: currentScrollTop,
    savedScrollTop: currentScrollTop,
  };
}

/**
 * Mark that the user explicitly added to the thread (send, option tap,
 * escalation) so the viewport follows them down even from far up.
 */
export function requestFollowState(
  state: ChatScrollFollowState,
): ChatScrollFollowState {
  return {
    ...state,
    follow: true,
  };
}

/**
 * Transition when the user taps the jump-to-latest button.
 */
export function jumpToLatestState(
  state: ChatScrollFollowState,
  currentScrollTop: number,
): ChatScrollFollowState {
  return {
    ...state,
    autoFollow: true,
    nearBottom: true,
    follow: false,
    lastScrollTop: currentScrollTop,
    savedScrollTop: currentScrollTop,
  };
}

/**
 * Reset scroll-follow state when starting a new thread / clearing chat locally.
 */
export function resetThreadScrollState(): ChatScrollFollowState {
  return createChatScrollFollowState();
}

/**
 * Reset scroll-follow state when switching to a saved conversation so it opens
 * following at the latest message.
 */
export function openConversationScrollState(): ChatScrollFollowState {
  return createChatScrollFollowState();
}

/**
 * Compute the scroll target when returning to the Chat tab from another tab.
 */
export function resolveTabReturnScroll(
  state: ChatScrollFollowState,
  input: { hasMessages: boolean; scrollHeight: number },
): TabReturnScrollTarget {
  const pinnedToBottom = input.hasMessages && (state.autoFollow || state.nearBottom);
  return {
    targetScrollTop: pinnedToBottom ? input.scrollHeight : state.savedScrollTop,
    pinnedToBottom,
  };
}

/**
 * Sync scroll-follow state immediately after restoring `el.scrollTop` on tab
 * return so the next scroll event never compares against a stale `lastScrollTop`.
 */
export function syncTabReturnScrollState(
  state: ChatScrollFollowState,
  input: { restoredScrollTop: number; pinnedToBottom: boolean },
): ChatScrollFollowState {
  return {
    ...state,
    autoFollow: input.pinnedToBottom ? true : state.autoFollow,
    nearBottom: input.pinnedToBottom ? true : state.nearBottom,
    lastScrollTop: input.restoredScrollTop,
    savedScrollTop: input.restoredScrollTop,
  };
}

/**
 * Compute the new scrollTop after prepending older messages above the current
 * viewport so the previously top visible message stays anchored in place.
 */
export function resolvePrependScrollTop(
  anchor: PrependScrollAnchor,
  nextScrollHeight: number,
): number {
  const delta = Math.max(0, nextScrollHeight - anchor.prevScrollHeight);
  return anchor.prevScrollTop + delta;
}

/**
 * Sync scroll-follow state after restoring scrollTop for prepended messages
 * without re-enabling bottom auto-follow.
 */
export function syncPrependScrollState(
  state: ChatScrollFollowState,
  restoredScrollTop: number,
): ChatScrollFollowState {
  return {
    ...state,
    autoFollow: false,
    nearBottom: false,
    follow: false,
    lastScrollTop: restoredScrollTop,
    savedScrollTop: restoredScrollTop,
  };
}
