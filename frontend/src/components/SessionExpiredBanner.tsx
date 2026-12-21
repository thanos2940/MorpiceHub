import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";

import { useAuth } from "../auth";
import { type PlexSignInPhase, usePlexSignIn } from "../hooks/usePlexSignIn";
import { saveReturnPath } from "../utils/returnPath";
import { AlertIcon, Spinner } from "./Icons";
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
  const { user, sessionExpired, refresh } = useAuth();
  const location = useLocation();

  const onBeforeRedirect = useCallback(() => {
    saveReturnPath(`${location.pathname}${location.search}`);
  }, [location.pathname, location.search]);

  const { phase, authUrl, signIn, reset } = usePlexSignIn({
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

  if (!user || !sessionExpired) return null;

  const message =
    phase === "denied"
      ? t("login.denied")
      : phase === "failed"
        ? t("login.failed")
        : phase === "unavailable"
          ? t("login.serverUnavailable")
          : t("common.sessionExpiredBanner");

  const actionClass =
    "hit-44 inline-flex min-h-[44px] w-full items-center justify-center whitespace-normal rounded-full border border-accent/30 bg-accent/[0.15] px-5 py-2.5 text-center text-subhead font-semibold leading-snug text-accent-text transition-[transform,background-color,color,opacity] hover:bg-accent/[0.24] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:scale-[0.98] active:bg-accent/[0.3] sm:w-auto";

  return (
    <StatusBannerCard
      role="alert"
      icon={
        phase === "waiting" ? (
          <Spinner className="h-5 w-5 text-accent-text" />
        ) : (
          <AlertIcon
            className={`h-5 w-5 ${phase === "denied" ? "text-danger" : "text-warning"}`}
          />
        )
      }
      message={phase === "waiting" ? t("login.connecting") : message}
      action={
        phase === "waiting" ? (
          authUrl ? (
            <a
              href={authUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={actionClass}
            >
              {t("login.openPlexAgain")}
            </a>
          ) : undefined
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
