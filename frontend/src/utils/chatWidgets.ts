import type { ResolvedEscalationState } from "./chatEscalations";

export type { ResolvedEscalationState };

export const WIDGET_LIST_PREVIEW_LIMIT = 8;

export interface EscalationItemLike {
  id: number | string;
  status: string;
  admin_reply?: string | null;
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

export interface QuotaWatchlistItemLike {
  status?: string | null;
  on_server?: boolean;
  is_complete?: boolean;
  stuck_reason?: string | null;
}

export type WatchlistStatusTone =
  | "tag-amber"
  | "tag-green"
  | "tag-blue"
  | "tag-orange"
  | "tag-gray";

/**
 * Resolves the display status and badge tone for a QuotaWatchlistWidget row.
 * Held, stuck, importing, and downloading states always take precedence over
 * `on_server` so partially downloaded TV shows never masquerade as available.
 */
export function resolveQuotaWatchlistStatus(item: QuotaWatchlistItemLike): {
  resolvedStatus: string;
  statusTone: WatchlistStatusTone;
  isHeld: boolean;
  isStuck: boolean;
  isImporting: boolean;
  isDownloading: boolean;
  isPartialOnServer: boolean;
} {
  const normalizedStatus = (item.status || "").trim().toLowerCase();
  const isHeld =
    normalizedStatus === "pending_approval" ||
    normalizedStatus === "held" ||
    normalizedStatus === "quota_exceeded" ||
    normalizedStatus === "watchlist_cap";
  const isStuck = normalizedStatus === "stuck" || Boolean(item.stuck_reason);
  const isImporting =
    normalizedStatus === "importing" || normalizedStatus === "importpending";
  const isDownloading = normalizedStatus === "downloading";
  const isComplete =
    item.is_complete !== undefined
      ? Boolean(item.is_complete)
      : Boolean(item.on_server);
  const isPartialOnServer = Boolean(item.on_server) && item.is_complete === false;

  const resolvedStatus = isHeld
    ? normalizedStatus
    : isStuck
      ? "stuck"
      : isImporting
        ? "importing"
        : isDownloading
          ? "downloading"
          : isComplete || (normalizedStatus === "completed" && item.is_complete !== false)
            ? "available"
            : normalizedStatus || "watchlisted";

  const statusTone: WatchlistStatusTone =
    isHeld || isStuck
      ? "tag-amber"
      : resolvedStatus === "available"
        ? "tag-green"
        : resolvedStatus === "importing"
          ? "tag-blue"
          : resolvedStatus === "downloading"
            ? "tag-orange"
            : "tag-gray";

  return {
    resolvedStatus,
    statusTone,
    isHeld,
    isStuck,
    isImporting,
    isDownloading,
    isPartialOnServer,
  };
}
