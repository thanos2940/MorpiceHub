import type { ResolvedEscalationState } from "./chatEscalations";

export type { ResolvedEscalationState };

export const WIDGET_LIST_PREVIEW_LIMIT = 8;

export interface EscalationItemLike {
  id: number | string;
  status: string;
  admin_reply?: string | null;
}

export function formatShortDate(raw: string | null | undefined, lang: "el" | "en"): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleDateString(lang === "el" ? "el-GR" : "en-US", {
    month: "short",
    day: "numeric",
  });
}

/**
 * Overlays tracked thread confirmation state onto a static escalation widget row.
 */
export function mergeEscalationState(
  item: EscalationItemLike,
  resolvedEscalations?: ReadonlyMap<string, ResolvedEscalationState>,
): { status: string; adminReply: string | null; isResolved: boolean } {
  const tracked = resolvedEscalations?.get(String(item.id));
  const status = tracked?.status || item.status;
  const trackedReply = tracked?.reply?.trim() ? tracked.reply : null;
  const staticReply = item.admin_reply?.trim() ? item.admin_reply : null;
  const adminReply = trackedReply ?? staticReply;
  const isResolved = status.toLowerCase() === "resolved";
  return { status, adminReply, isResolved };
}

/**
 * Slices a widget list to a preview limit unless expanded, returning overflow
 * metadata for rendering a show-more/show-less toggle.
 */
export function sliceWidgetItems<T>(
  items: ReadonlyArray<T>,
  expanded: boolean,
  limit = WIDGET_LIST_PREVIEW_LIMIT,
): {
  visibleItems: T[];
  hiddenCount: number;
  hasOverflow: boolean;
} {
  const safeLimit = Math.max(0, limit);
  const hasOverflow = items.length > safeLimit;
  if (!hasOverflow || expanded) {
    return {
      visibleItems: items.slice(),
      hiddenCount: 0,
      hasOverflow,
    };
  }
  return {
    visibleItems: items.slice(0, safeLimit),
    hiddenCount: items.length - safeLimit,
    hasOverflow: true,
  };
}
