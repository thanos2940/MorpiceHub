import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";

import { api, ApiError, PIN_PENDING } from "../api";
import { useAuth } from "../auth";
import {
  classifyLoginError,
  isUnavailableLoginError,
  MAX_CONSECUTIVE_SERVER_ERRORS,
} from "../utils/loginErrors";
import { isStandalone } from "../utils/platform";
import { saveReturnPath } from "../utils/returnPath";
import { AlertIcon, Spinner } from "./Icons";
import { StatusBannerCard } from "./StatusBannerSlot";

type Phase = "idle" | "waiting" | "denied" | "failed" | "unavailable";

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

const POLL_INTERVAL = 2000;
const POLL_TIMEOUT = 5 * 60 * 1000;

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
  const location = useLocation();
  const [phase, setPhase] = useState<Phase>("idle");
  const phaseRef = useRef<Phase>(phase);
  phaseRef.current = phase;
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const timer = useRef<number | null>(null);
  const cancelled = useRef(false);
  const inFlight = useRef(false);
  const tickNow = useRef<(() => void) | null>(null);

  const stopPolling = useCallback(() => {
    cancelled.current = true;
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  useEffect(() => {
    if (!sessionExpired || !user) {
      stopPolling();
      setPhase("idle");
      setAuthUrl(null);
    }
  }, [sessionExpired, user, stopPolling]);

  const startPolling = useCallback(() => {
    stopPolling();
    cancelled.current = false;
    const startedAt = Date.now();
    let consecutiveServerErrors = 0;

    const tick = async () => {
      if (cancelled.current || inFlight.current) return;

      if (Date.now() - startedAt > POLL_TIMEOUT) {
        stopPolling();
        setPhase("failed");
        return;
      }

      inFlight.current = true;
      let shouldScheduleNext = false;
      try {
        const result = await api.claimLogin();
        if (cancelled.current) return;
        consecutiveServerErrors = 0;
        if (result !== PIN_PENDING) {
          stopPolling();
          await refresh();
          return;
        }
        shouldScheduleNext = true;
      } catch (error) {
        if (cancelled.current) return;
        if (error instanceof ApiError) {
          if (error.status === 403) {
            stopPolling();
            setPhase("denied");
            return;
          }
          if (error.status === 400) {
            stopPolling();
            setPhase("failed");
            return;
          }
        }
        if (isUnavailableLoginError(error)) {
          consecutiveServerErrors += 1;
          if (consecutiveServerErrors >= MAX_CONSECUTIVE_SERVER_ERRORS) {
            stopPolling();
            setPhase("unavailable");
            return;
          }
        }
        shouldScheduleNext = true;
      } finally {
        inFlight.current = false;
      }

      if (cancelled.current || !shouldScheduleNext) return;
      timer.current = window.setTimeout(() => void tick(), POLL_INTERVAL);
    };

    tickNow.current = () => {
      if (cancelled.current || inFlight.current) return;
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
      void tick();
    };
    void tick();
  }, [refresh, stopPolling]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible" && !cancelled.current) tickNow.current?.();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  const signIn = useCallback(async () => {
    setPhase("waiting");
    try {
      const { auth_url } = await api.startLogin();
      setAuthUrl(auth_url);
      if (isStandalone()) {
        saveReturnPath(`${location.pathname}${location.search}`);
        window.location.href = auth_url;
        return;
      }
      const opened = window.open(auth_url, "_blank");
      if (!opened) {
        saveReturnPath(`${location.pathname}${location.search}`);
        window.location.href = auth_url;
        return;
      }
      opened.opener = null;
      startPolling();
    } catch (error) {
      setPhase(classifyLoginError(error));
    }
  }, [location.pathname, location.search, startPolling]);

  const cancelWaiting = useCallback(() => {
    stopPolling();
    setPhase("idle");
    setAuthUrl(null);
  }, [stopPolling]);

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

  if (!user || !sessionExpired) return null;

  const message = offline
    ? t("common.offlineBanner")
    : phase === "waiting"
      ? t("login.connecting")
      : phase === "denied"
        ? t("login.denied")
        : phase === "failed"
          ? t("login.failed")
          : phase === "unavailable"
            ? t("login.serverUnavailable")
            : t("common.sessionExpiredBanner");

  const actionClass =
    "hit-44 inline-flex min-h-[44px] w-full items-center justify-center whitespace-normal rounded-full border border-accent/30 bg-accent/[0.15] px-5 py-2.5 text-center text-subhead font-semibold leading-snug text-accent-text transition-[transform,background-color,color,opacity] hover:bg-accent/[0.24] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:scale-[0.98] active:bg-accent/[0.26] sm:w-auto";
  const secondaryActionClass =
    "hit-44 inline-flex min-h-[44px] w-full items-center justify-center whitespace-normal rounded-full border border-white/10 bg-white/[0.06] px-5 py-2.5 text-center text-subhead font-semibold leading-snug text-label-2 transition-[transform,background-color,color,opacity] hover:bg-white/[0.12] hover:text-label focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:scale-[0.98] sm:w-auto";
  const retryActionClass =
    "hit-44 inline-flex min-h-[44px] w-full items-center justify-center whitespace-normal rounded-full border border-warning/30 bg-warning/[0.14] px-5 py-2.5 text-center text-subhead font-semibold leading-snug text-warning transition-[transform,background-color,color,opacity] hover:bg-warning/[0.22] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:scale-[0.98] active:bg-warning/[0.24] disabled:opacity-60 sm:w-auto";

  return (
    <StatusBannerCard
      role="alert"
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
              onClick={cancelWaiting}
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
