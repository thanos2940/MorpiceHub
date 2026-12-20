import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";

import { api, ApiError, PIN_PENDING } from "../api";
import { useAuth } from "../auth";
import { isStandalone } from "../utils/platform";
import { saveReturnPath } from "../utils/returnPath";
import { AlertIcon, Spinner } from "./Icons";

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
const MAX_CONSECUTIVE_SERVER_ERRORS = 3;

function isServerErrorStatus(status: number): boolean {
  return status >= 500 && status < 600;
}

/**
 * Root-level floating frosted-glass session-expired banner.
 *
 * Mounts above authenticated routes whenever a mid-session 401 arrives so the
 * active view (and any unsaved chat draft) stays mounted while the user signs
 * back in with Plex in place.
 */
export function SessionExpiredBanner() {
  const { t } = useTranslation();
  const { user, sessionExpired, refresh } = useAuth();
  const location = useLocation();
  const [phase, setPhase] = useState<Phase>("idle");
  const phaseRef = useRef<Phase>(phase);
  phaseRef.current = phase;
  const [authUrl, setAuthUrl] = useState<string | null>(null);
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
          if (isServerErrorStatus(error.status)) {
            consecutiveServerErrors += 1;
            if (consecutiveServerErrors >= MAX_CONSECUTIVE_SERVER_ERRORS) {
              stopPolling();
              setPhase("unavailable");
              return;
            }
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
    } catch {
      setPhase("failed");
    }
  }, [location.pathname, location.search, startPolling]);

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

  return (
    <div className="pointer-events-none fixed inset-x-0 top-[calc(var(--safe-top)+68px)] z-50 flex justify-center px-5 sm:px-6 lg:left-[272px] lg:px-8">
      <div
        role="alert"
        className="glass pointer-events-auto flex w-full max-w-full flex-col gap-2 rounded-2xl border border-white/10 px-3.5 py-2.5 text-footnote font-medium text-label shadow-[0_8px_24px_rgba(0,0,0,0.35)] animate-banner-in sm:inline-flex sm:w-auto sm:flex-row sm:items-center sm:gap-2.5 sm:rounded-full sm:py-1.5 sm:pl-3.5 sm:pr-2"
      >
        {phase === "waiting" ? (
          <>
            <div className="flex min-w-0 items-start gap-2.5 sm:items-center">
              <Spinner className="mt-0.5 h-4 w-4 shrink-0 text-accent-text sm:mt-0" />
              <span className="min-w-0 whitespace-normal break-words leading-snug">
                {t("login.connecting")}
              </span>
            </div>
            {authUrl && (
              <>
                <span aria-hidden="true" className="hidden h-3.5 w-px shrink-0 bg-white/15 sm:block" />
                <a
                  href={authUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-[44px] w-full shrink-0 items-center justify-center whitespace-normal break-words rounded-xl bg-fill px-3 py-2 text-center text-footnote font-semibold text-accent-text transition-colors hover:text-warning focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:opacity-80 sm:w-auto sm:whitespace-nowrap sm:rounded-full sm:bg-transparent sm:px-2 sm:py-1"
                >
                  {t("login.openPlexAgain")}
                </a>
              </>
            )}
          </>
        ) : (
          <>
            <div className="flex min-w-0 items-start gap-2.5 sm:items-center">
              <AlertIcon
                className={`mt-0.5 h-4 w-4 shrink-0 sm:mt-0 ${phase === "denied" ? "text-danger" : "text-warning"}`}
              />
              <span className="min-w-0 whitespace-normal break-words leading-snug">{message}</span>
            </div>
            <span aria-hidden="true" className="hidden h-3.5 w-px shrink-0 bg-white/15 sm:block" />
            <button
              type="button"
              onClick={() => void signIn()}
              className="inline-flex min-h-[44px] w-full shrink-0 items-center justify-center whitespace-normal break-words rounded-xl bg-fill px-3 py-2 text-center text-footnote font-semibold text-accent-text transition-colors hover:text-warning focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:opacity-80 sm:w-auto sm:whitespace-nowrap sm:rounded-full sm:bg-transparent sm:px-2 sm:py-1"
            >
              {phase === "idle" ? t("login.signIn") : t("login.retry")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
