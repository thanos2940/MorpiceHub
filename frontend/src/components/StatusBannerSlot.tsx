import { Suspense, type ReactNode } from "react";

import { useAuth } from "../auth";
import { retryableLazy as lazy } from "../utils/retryableLazy";
import { OfflineBanner } from "./OfflineBanner";
import { QuietChunkBoundary } from "./QuietChunkBoundary";

const SessionExpiredBanner = lazy(() => import("./SessionExpiredBanner"));

export type ActiveStatusBanner = "session-expired" | "offline" | null;

/**
 * Returns which top-level recovery banner is currently active, preserving the
 * priority rule where an expired session suppresses the offline banner.
 */
export function useActiveStatusBanner(): ActiveStatusBanner {
  const { user, sessionExpired, offline } = useAuth();
  if (user && sessionExpired) return "session-expired";
  if (offline) return "offline";
  return null;
}

/**
 * Shared compact frosted-glass recovery card used inside `StatusBannerSlot`.
 *
 * Stacks vertically on phones so multi-line English and Greek copy wraps
 * cleanly without truncation above a full-width 44px pill action, and aligns
 * horizontally on wider screens beside the desktop sidebar.
 */
export function StatusBannerCard({
  icon,
  message,
  action,
}: {
  icon: ReactNode;
  message: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="glass mx-auto flex w-full max-w-3xl flex-col gap-3.5 rounded-card border border-white/10 p-4 text-subhead font-medium text-label shadow-[0_8px_24px_rgba(0,0,0,0.35)] animate-banner-in sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center">
        <span aria-hidden="true" className="mt-0.5 flex shrink-0 sm:mt-0">
          {icon}
        </span>
        <p className="min-w-0 flex-1 break-words leading-[1.4] text-label">
          {message}
        </p>
      </div>
      {action && (
        <div className="flex shrink-0 items-center sm:justify-end">
          {action}
        </div>
      )}
    </div>
  );
}

/**
 * Shared in-flow top status slot mounted above `<main>` in `Layout` and above
 * the boot and signed-out shells in `App`.
 *
 * When a recovery banner is active, this slot absorbs `var(--safe-top)` so
 * `NavBar` below it omits duplicate top safe-area padding via `--nav-safe-top`.
 */
export function StatusBannerSlot() {
  const activeBanner = useActiveStatusBanner();
  if (!activeBanner) return null;

  return (
    <div
      data-status-banner-slot=""
      className="relative z-20 shrink-0 px-5 pb-2 pt-[calc(var(--safe-top)+12px)] sm:px-6 lg:px-8"
    >
      {activeBanner === "session-expired" && (
        <QuietChunkBoundary
          resetKey={activeBanner}
          onRetry={SessionExpiredBanner.reset}
        >
          <Suspense fallback={null}>
            <SessionExpiredBanner />
          </Suspense>
        </QuietChunkBoundary>
      )}
      <OfflineBanner />
    </div>
  );
}
