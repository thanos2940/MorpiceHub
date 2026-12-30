import { createContext, useContext, useEffect, useRef } from "react";

export type TabRoute = "/" | "/requests" | "/subtitles" | "/guides" | "/admin" | "/account";

const MEMBER_TABS: readonly TabRoute[] = ["/", "/requests", "/subtitles", "/guides", "/account"];
const ADMIN_TABS: readonly TabRoute[] = ["/", "/requests", "/subtitles", "/admin", "/account"];

/**
 * The five tab roots for a role, in tab-bar and swipe order.
 *
 * For the owner, Admin takes Help's place; Help then lives one tap away in
 * Account. The arrays are constants, so they are safe as hook dependencies.
 */
export function tabsForRole(role?: string | null): readonly TabRoute[] {
  return role === "admin" ? ADMIN_TABS : MEMBER_TABS;
}

/** A quarter of the screen commits, as does a quick flick past 40 px. */
export const TAB_SWIPE_COMMIT_FRACTION = 0.25;
export const TAB_SWIPE_COMMIT_VELOCITY = 0.45; // px per ms
/** The prototype's pager curve: quick off the mark, long soft landing. */
export const TAB_SWIPE_EASE = "cubic-bezier(0.22, 0.9, 0.24, 1)";

/**
 * What swiping right on the first tab does instead of moving to a tab that
 * isn't there. The chat registers one that pulls out its History drawer.
 */
export interface TabSwipeLeadingHandler {
  start: () => void;
  move: (dx: number) => void;
  end: (commit: boolean) => void;
}

export interface TabSwipeLeadingRegistry {
  current: TabSwipeLeadingHandler | null;
}

export const TabSwipeLeadingContext = createContext<TabSwipeLeadingRegistry | null>(null);

/** Registers the first tab's swipe-right handler while `handler` is set. */
export function useTabSwipeLeading(handler: TabSwipeLeadingHandler | null): void {
  const registry = useContext(TabSwipeLeadingContext);
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const enabled = Boolean(handler);

  useEffect(() => {
    if (!registry || !enabled) return;
    const proxy: TabSwipeLeadingHandler = {
      start: () => handlerRef.current?.start(),
      move: (dx) => handlerRef.current?.move(dx),
      end: (commit) => handlerRef.current?.end(commit),
    };
    registry.current = proxy;
    return () => {
      if (registry.current === proxy) registry.current = null;
    };
  }, [registry, enabled]);
}

/** Whether a release at `dx` after `ms` milliseconds moves on. */
export function tabSwipeCommits(dx: number, ms: number, width: number): boolean {
  const distance = Math.abs(dx);
  const velocity = distance / Math.max(1, ms);
  return (
    distance > width * TAB_SWIPE_COMMIT_FRACTION ||
    (distance > 40 && velocity > TAB_SWIPE_COMMIT_VELOCITY)
  );
}
