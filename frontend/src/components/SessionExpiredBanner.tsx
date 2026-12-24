import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";

import { useAuth } from "../auth";
import { type PlexSignInPhase, usePlexSignIn } from "../hooks/usePlexSignIn";
import { saveReturnPath } from "../utils/returnPath";
import { AlertIcon, Spinner } from "./Icons";
import { useLiveAnnouncer } from "./LiveAnnouncer";
import { StatusBannerCard } from "./StatusBannerSlot";

type InPlaceSignInListener = () => void;
const inPlaceSignInListeners = new Set<InPlaceSignInListener>();

/**
 * Trigger the mounted SessionExpiredBanner's in-place Plex PIN sign-in flow
 * without unmounting the active page.
 */
export function triggerInPlaceSignIn(): boolean {
  if (inPlaceSignInListeners.size === 0) return false;
  for (const listener of inPlaceSignInListeners) {
    listener();
  }
  return true;
}

/**
 * In-flow frosted-glass session-expired recovery card.
 *
 * Mounts inside `StatusBannerSlot` whenever a mid-session 401 arrives so the
 * active view (and any unsaved chat draft) stays mounted while the user signs
 * back in with Plex in place.
 */
export function SessionExpiredBanner() {
  const { t } = useTranslation();
  const { user, offline, sessionExpired, refresh } = useAuth();
  const [retrying, setRetrying] = useState(false);
  const { announce } = useLiveAnnouncer();
  const location = useLocation();

  const onBeforeRedirect = useCallback(() => {
    saveReturnPath(`${location.pathname}${location.search}`);
  }, [location.pathname, location.search]);

  const { phase, authUrl, retryAfterSeconds, signIn, reset } = usePlexSignIn({
    refresh,
    onBeforeRedirect,
  });

  const phaseRef = useRef<PlexSignInPhase>(phase);
  phaseRef.current = phase;

  useEffect(() => {
    if (!sessionExpired || !user) {
      reset();
    }
  }, [sessionExpired, user, reset]);

  useEffect(() => {
    if (!offline && phase === "offline") {
      reset();
    }
  }, [offline, phase, reset]);

  const handleRetry = useCallback(async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await refresh();
    } finally {
      setRetrying(false);
    }
  }, [refresh, retrying]);

  const signInRef = useRef(signIn);
  signInRef.current = signIn;

  useEffect(() => {
    const onTrigger = () => {
      if (phaseRef.current === "waiting") return;
      void signInRef.current();
    };
    inPlaceSignInListeners.add(onTrigger);
    return () => {
      inPlaceSignInListeners.delete(onTrigger);
    };
  }, []);

  const isVisible = Boolean(user && sessionExpired);

  const message =
    offline || phase === "offline"
      ? t("common.offlineBanner")
      : phase === "waiting"
      ? t("login.connecting")
      : phase === "denied"
        ? t("login.denied")
        : phase === "failed"
          ? t("login.failed")
          : phase === "maintenance"
            ? t("login.maintenance")
            : phase === "unavailable"
              ? retryAfterSeconds !== null && retryAfterSeconds > 0
                ? t("login.serverUnavailableRetry", { seconds: retryAfterSeconds })
                : t("login.serverUnavailable")
              : t("common.sessionExpiredBanner");

  // Announced through the persistent root live regions so the message is
  // spoken even though this card mounts and unmounts with the session state.
  useEffect(() => {
    if (!isVisible) return;
    announce(message, !offline && phase === "waiting" ? "polite" : "assertive");
  }, [isVisible, offline, phase, message, announce]);

  if (!isVisible) return null;

  const actionClass =
    "hit-44 inline-flex min-h-[44px] w-full items-center justify-center whitespace-normal rounded-full border border-accent/30 bg-accent/[0.15] px-5 py-2.5 text-center text-subhead font-semibold leading-snug text-accent-text transition-[transform,background-color,color,opacity] hover:bg-accent/[0.24] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:scale-[0.98] active:bg-accent/[0.26] sm:w-auto";
  const secondaryActionClass =
    "hit-44 inline-flex min-h-[44px] w-full items-center justify-center whitespace-normal rounded-full border border-white/10 bg-white/[0.06] px-5 py-2.5 text-center text-subhead font-semibold leading-snug text-label-2 transition-[transform,background-color,color,opacity] hover:bg-white/[0.12] hover:text-label focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:scale-[0.98] sm:w-auto";
  const retryActionClass =
    "hit-44 inline-flex min-h-[44px] w-full items-center justify-center whitespace-normal rounded-full border border-warning/30 bg-warning/[0.14] px-5 py-2.5 text-center text-subhead font-semibold leading-snug text-warning transition-[transform,background-color,color,opacity] hover:bg-warning/[0.22] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:scale-[0.98] active:bg-warning/[0.24] disabled:opacity-60 sm:w-auto";

  return (
    <StatusBannerCard
      icon={
        !offline && phase === "waiting" ? (
          <Spinner className="h-5 w-5 text-accent-text" />
        ) : (
          <AlertIcon
            className={`h-5 w-5 ${!offline && phase === "denied" ? "text-danger" : "text-warning"}`}
          />
        )
      }
      message={message}
      action={
        offline ? (
          <button
            type="button"
            onClick={() => void handleRetry()}
            disabled={retrying}
            className={retryActionClass}
          >
            {t("common.retry")}
          </button>
        ) : phase === "waiting" ? (
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
            <button
              type="button"
              onClick={reset}
              className={secondaryActionClass}
            >
              {t("common.cancel")}
            </button>
            {authUrl && (
              <a
                href={authUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={actionClass}
              >
                {t("login.openPlexAgain")}
              </a>
            )}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => void signIn()}
            className={actionClass}
          >
            {phase === "idle" ? t("login.signIn") : t("login.retry")}
          </button>
        )
      }
    />
  );
}
