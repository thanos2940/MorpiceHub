import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";

import { useAuth } from "../auth";
import { AlertIcon } from "./Icons";

/**
 * Root-level floating frosted-glass offline banner.
 *
 * Mounts above both signed-out and signed-in routes so cold-start failures
 * and mid-session drops always surface a plain-language status pill with a
 * one-tap Retry action without pushing page layout or overlapping safe areas.
 */
export function OfflineBanner() {
  const { t } = useTranslation();
  const { user, offline, sessionExpired, refresh } = useAuth();
  const { pathname } = useLocation();
  const [retrying, setRetrying] = useState(false);

  const handleRetry = useCallback(async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await refresh();
    } finally {
      setRetrying(false);
    }
  }, [refresh, retrying]);

  if (!offline || (user && sessionExpired)) return null;

  const hasTopBar = Boolean(user) || pathname === "/guides" || pathname.startsWith("/guides/");

  return (
    <div
      className={[
        "pointer-events-none fixed inset-x-0 z-50 flex justify-center px-5 sm:px-6 lg:px-8",
        hasTopBar ? "top-[calc(var(--safe-top)+68px)]" : "top-[calc(var(--safe-top)+16px)]",
      ].join(" ")}
    >
      <div
        role="status"
        aria-live="polite"
        className="glass pointer-events-auto inline-flex max-w-full items-center gap-2.5 rounded-full border border-white/10 py-1.5 pl-3.5 pr-2 text-footnote font-medium text-label shadow-[0_8px_24px_rgba(0,0,0,0.35)] animate-banner-in"
      >
        <AlertIcon className="h-4 w-4 shrink-0 text-warning" />
        <span className="truncate">{t("common.offlineBanner")}</span>
        <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-white/15" />
        <button
          type="button"
          onClick={() => void handleRetry()}
          disabled={retrying}
          className="hit-44 shrink-0 whitespace-nowrap rounded-full px-2 py-1 text-footnote font-semibold text-warning transition-colors hover:text-accent-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:opacity-80 disabled:opacity-60"
        >
          {t("common.retry")}
        </button>
      </div>
    </div>
  );
}
