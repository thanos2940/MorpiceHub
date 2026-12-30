import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useScrollFade } from "../hooks/useScrollFade";
import { ScrollFadeOverlays } from "./ScrollFadeOverlays";

/**
 * Lightweight horizontal scroll container for Markdown tables in Chat.
 * Shares ScrollFadeStrip's ResizeObserver + MutationObserver + rAF-coalesced
 * warm-canvas edge fades without negative full-bleed margins or flex pill rows.
 */
export function MarkdownTableScroll({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const tableLabel = t("chat.scrollableTable", "Scrollable table");
  const { scrollRef, scrollCue, scheduleUpdateScrollCue } = useScrollFade();

  return (
    <div className="prose-table-wrap relative max-w-full">
      <div
        ref={scrollRef}
        tabIndex={0}
        role="region"
        aria-label={tableLabel}
        onScroll={scheduleUpdateScrollCue}
        className="prose-table-scroll overflow-x-auto overscroll-x-contain scrollbar-none rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
      >
        {children}
      </div>
      <ScrollFadeOverlays left={scrollCue.left} right={scrollCue.right} />
    </div>
  );
}

export default MarkdownTableScroll;
