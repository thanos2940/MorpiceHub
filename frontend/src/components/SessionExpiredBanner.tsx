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

type Phase = "idle" | "waiting" | "denied" | "failed" | "unavailable";

const POLL_INTERVAL = 2000;
const POLL_TIMEOUT = 5 * 60 * 1000;

/**
 * Root-level floating frosted-glass session-expired banner.
 *
 * Mounts above authenticated routes whenever a mid-session 401 arrives so the
 * active view (and any unsaved chat draft) stays mounted while the user signs
 * back in with Plex in place.
 */
export function SessionExpiredBanner() {
  const { t } = useTranslation();
  const { user, offline, sessionExpired, refresh } = useAuth();
  const location = useLocation();
  const [phase, setPhase] = useState<Phase>("idle");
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

  return (
    <div className="pointer-events-none fixed inset-x-0 top-[calc(var(--safe-top)+68px)] z-50 flex justify-center px-4 sm:px-6 lg:left-[272px] lg:px-8">
      <div
        role="alert"
        className="glass pointer-events-auto w-full max-w-md rounded-2xl border border-white/10 text-footnote font-medium text-label shadow-[0_8px_24px_rgba(0,0,0,0.35)] animate-banner-in"
      >
        <div className="flex items-start gap-2.5 px-4 py-3">
          {!offline && phase === "waiting" ? (
            <Spinner className="mt-0.5 h-4 w-4 shrink-0 text-accent-text" />
          ) : (
            <AlertIcon
              className={`mt-0.5 h-4 w-4 shrink-0 ${!offline && phase === "denied" ? "text-danger" : "text-warning"}`}
            />
          )}
          <p className="min-w-0 flex-1 break-words leading-relaxed text-label">{message}</p>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-white/10 px-3 py-1">
          {offline ? (
            <button
              type="button"
              onClick={() => void handleRetry()}
              disabled={retrying}
              className="hit-44 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl px-3 text-footnote font-semibold text-warning transition-colors hover:bg-white/[0.06] hover:text-accent-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:opacity-80 disabled:opacity-60"
            >
              {t("common.retry")}
            </button>
          ) : phase === "waiting" ? (
            <>
              <button
                type="button"
                onClick={cancelWaiting}
                className="hit-44 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl px-3 text-footnote font-semibold text-label-2 transition-colors hover:bg-white/[0.06] hover:text-label focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:opacity-80"
              >
                {t("common.cancel")}
              </button>
              {authUrl && (
                <a
                  href={authUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hit-44 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl px-3 text-footnote font-semibold text-accent-text transition-colors hover:bg-white/[0.06] hover:text-warning focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:opacity-80"
                >
                  {t("login.openPlexAgain")}
                </a>
              )}
            </>
          ) : (
            <button
              type="button"
              onClick={() => void signIn()}
              className="hit-44 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl px-3 text-footnote font-semibold text-accent-text transition-colors hover:bg-white/[0.06] hover:text-warning focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:opacity-80"
            >
              {phase === "idle" ? t("login.signIn") : t("login.retry")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
