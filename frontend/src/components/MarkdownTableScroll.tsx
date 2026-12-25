import type { ReactNode } from "react";
import { useScrollFade } from "../hooks/useScrollFade";
import { ScrollFadeOverlays } from "./ScrollFadeOverlays";

/**
 * Lightweight horizontal scroll container for Markdown tables in Chat.
 * Shares ScrollFadeStrip's ResizeObserver + MutationObserver + rAF-coalesced
 * warm-canvas edge fades without negative full-bleed margins or flex pill rows.
 */
export function MarkdownTableScroll({ children }: { children: ReactNode }) {
  const { scrollRef, scrollCue, scheduleUpdateScrollCue } = useScrollFade();

  return (
    <div className="prose-table-wrap relative max-w-full">
      <div
        ref={scrollRef}
        onScroll={scheduleUpdateScrollCue}
        className="prose-table-scroll overflow-x-auto overscroll-x-contain scrollbar-none"
      >
        {children}
      </div>
      <ScrollFadeOverlays left={scrollCue.left} right={scrollCue.right} />
    </div>
  );
}
