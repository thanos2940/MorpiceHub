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
 * Shared frosted-glass recovery card used inside `StatusBannerSlot`.
 *
 * Defaults to stacking vertically on phones so multi-action banners (like
 * `SessionExpiredBanner`) wrap cleanly above full-width 44px pill actions.
 * Passing `compact` renders a single horizontal row on mobile with `flex-wrap`
 * so short status notices (like `OfflineBanner`) stay under 76px tall at normal
 * text sizes and wrap the action pill only at large Dynamic Type scales.
 */
export function StatusBannerCard({
  icon,
  message,
  action,
  compact = false,
}: {
  icon: ReactNode;
  message: ReactNode;
  action?: ReactNode;
  compact?: boolean;
}) {
  return (
    <div
      className={
        compact
          ? "glass mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-card border border-white/10 px-3.5 py-1.5 text-subhead font-medium text-label shadow-[0_8px_24px_rgba(0,0,0,0.35)] animate-banner-in sm:flex-nowrap sm:gap-4 sm:px-4 sm:py-2"
          : "glass mx-auto flex w-full max-w-3xl flex-col gap-3.5 rounded-card border border-white/10 p-4 text-subhead font-medium text-label shadow-[0_8px_24px_rgba(0,0,0,0.35)] animate-banner-in sm:flex-row sm:items-center sm:justify-between sm:gap-4"
      }
    >
      <div
        className={
          compact
            ? "flex min-w-[min(100%,calc(11rem*var(--dt,1)))] flex-1 items-center gap-2.5"
            : "flex min-w-0 flex-1 items-start gap-3 sm:items-center"
        }
      >
        <span aria-hidden="true" className={compact ? "flex shrink-0" : "mt-0.5 flex shrink-0 sm:mt-0"}>
          {icon}
        </span>
        <p
          className={
            compact
              ? "min-w-0 flex-1 break-words leading-[1.35] text-label"
              : "min-w-0 flex-1 break-words leading-[1.4] text-label"
          }
        >
          {message}
        </p>
      </div>
      {action && (
        <div
          className={
            compact
              ? "flex shrink-0 items-center justify-end"
              : "flex shrink-0 items-center sm:justify-end"
          }
        >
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
      className="relative z-20 shrink-0 px-5 pb-0.5 pt-[calc(var(--safe-top)+12px)] sm:px-6 sm:pb-2 lg:px-8"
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
