import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * Lets a page contribute content to the desktop sidebar without lifting its
 * state into `Layout`.
 *
 * The chat's conversation list belongs *visually* in the sidebar but belongs
 * *logically* to the chat page, which owns the streaming state, the current
 * conversation and the delete handlers. Hoisting all of that into `Layout` to
 * satisfy the layout would be the wrong trade, so the page renders into a
 * container the sidebar provides.
 *
 * The container is null below `lg`, where there is no sidebar — pages must
 * keep their own mobile presentation.
 */
const SidebarSlotContext = createContext<HTMLElement | null>(null);

export const SidebarSlotProvider = SidebarSlotContext.Provider;

export function useSidebarSlot(): HTMLElement | null {
  return useContext(SidebarSlotContext);
}

export function SidebarSlot({ children }: { children: ReactNode }) {
  const target = useSidebarSlot();
  if (!target) return null;
  return createPortal(children, target);
}
