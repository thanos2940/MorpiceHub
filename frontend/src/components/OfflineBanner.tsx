import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";

import { useAuth } from "../auth";
import { AlertIcon } from "./Icons";
import { StatusBannerCard } from "./StatusBannerSlot";

/**
 * In-flow frosted-glass offline recovery card.
 *
 * Mounts inside `StatusBannerSlot` across boot, signed-out, and signed-in
 * shells so cold-start failures and mid-session drops always surface a clear
 * status message with a 44px Retry control without overlapping headings.
 */
export function OfflineBanner() {
  const { t } = useTranslation();
  const { user, offline, sessionExpired, refresh } = useAuth();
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

  return (
    <StatusBannerCard
      role="status"
      ariaLive="polite"
      icon={<AlertIcon className="h-5 w-5 text-warning" />}
      message={t("common.offlineBanner")}
      action={
        <button
          type="button"
          onClick={() => void handleRetry()}
          disabled={retrying}
          className="hit-44 inline-flex min-h-[44px] w-full items-center justify-center whitespace-normal rounded-full border border-warning/30 bg-warning/[0.14] px-5 py-2.5 text-center text-subhead font-semibold leading-snug text-warning transition-[transform,background-color,color,opacity] hover:bg-warning/[0.22] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:scale-[0.98] active:bg-warning/[0.24] disabled:opacity-60 sm:w-auto"
        >
          {t("common.retry")}
        </button>
      }
    />
  );
}
