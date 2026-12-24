import { useCallback, useEffect, useRef, useState } from "react";

import { api, ApiError, PIN_PENDING } from "../api";
import {
  classifyLoginError,
  getLoginRetryAfterSeconds,
  isImmediateStopLoginError,
  isOfflineLoginError,
  isServerErrorStatus,
  isUnavailableLoginError,
  MAX_CONSECUTIVE_SERVER_ERRORS,
} from "../utils/loginErrors";
import { isStandalone } from "../utils/platform";

export {
  classifyLoginError,
  getLoginRetryAfterSeconds,
  isImmediateStopLoginError,
  isOfflineLoginError,
  isServerErrorStatus,
  isUnavailableLoginError,
  MAX_CONSECUTIVE_SERVER_ERRORS,
};

// "handoff": Plex approved the sign-in in a browser that did not start it —
// typically Safari, when the sign-in began in the home-screen app. The app
// itself completes the login; this window only needs to say so.
export type PlexSignInPhase =
  | "idle"
  | "waiting"
  | "denied"
  | "failed"
  | "unavailable"
  | "offline"
  | "maintenance"
  | "handoff";

export const POLL_INTERVAL = 2000;
export const POLL_TIMEOUT = 5 * 60 * 1000;
export function classifyBadRequestPhase(allowHandoff: boolean): "handoff" | "failed" {
  return allowHandoff ? "handoff" : "failed";
}

export interface UsePlexSignInOptions {
  refresh: () => Promise<void>;
  onCallback?: boolean;
  onBeforeRedirect?: () => void;
}

export interface UsePlexSignInResult {
  phase: PlexSignInPhase;
  authUrl: string | null;
  retryAfterSeconds: number | null;
  signIn: () => Promise<void>;
  stopPolling: () => void;
  reset: () => void;
}

export function usePlexSignIn({
  refresh,
  onCallback = false,
  onBeforeRedirect,
}: UsePlexSignInOptions): UsePlexSignInResult {
  const [phase, setPhase] = useState<PlexSignInPhase>("idle");
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [retryAfterSeconds, setRetryAfterSeconds] = useState<number | null>(null);
  const timer = useRef<number | null>(null);
  const cancelled = useRef(false);
  const inFlight = useRef(false);
  const tickNow = useRef<(() => void) | null>(null);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const onBeforeRedirectRef = useRef(onBeforeRedirect);
  onBeforeRedirectRef.current = onBeforeRedirect;

  const stopPolling = useCallback(() => {
    cancelled.current = true;
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const reset = useCallback(() => {
    stopPolling();
    setPhase("idle");
    setAuthUrl(null);
    setRetryAfterSeconds(null);
  }, [stopPolling]);

  /**
   * Poll the claim endpoint until Plex reports the PIN approved.
   *
   * A self-scheduling chain rather than `setInterval`: the PIN is single-use,
   * so a claim that outlives the interval and gets a second request stacked on
   * top means one of the two loses the race and reports "sign-in didn't
   * complete" over a login that actually succeeded.
   */
  const startPolling = useCallback(
    (allowHandoff = false) => {
      stopPolling();
      cancelled.current = false;
      const startedAt = Date.now();
      let consecutiveServerErrors = 0;

      const tick = async () => {
        if (cancelled.current || inFlight.current) return;

        if (Date.now() - startedAt > POLL_TIMEOUT) {
          stopPolling();
          setRetryAfterSeconds(null);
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
            setRetryAfterSeconds(null);
            await refreshRef.current();
            return;
          }
          // PIN_PENDING: the user has not approved in Plex yet. Keep waiting.
          shouldScheduleNext = true;
        } catch (error) {
          if (cancelled.current) return;
          if (error instanceof ApiError) {
            if (error.status === 403) {
              stopPolling();
              setRetryAfterSeconds(null);
              setPhase("denied");
              return;
            }
            if (error.status === 400) {
              // No sign-in in progress *here*. Landing on the callback like
              // that means another window (the installed app) started it.
              stopPolling();
              setRetryAfterSeconds(null);
              setPhase(classifyBadRequestPhase(allowHandoff));
              return;
            }
          }
          if (isImmediateStopLoginError(error)) {
            stopPolling();
            setRetryAfterSeconds(getLoginRetryAfterSeconds(error));
            setPhase(classifyLoginError(error));
            return;
          }
          if (isOfflineLoginError(error) || isUnavailableLoginError(error)) {
            consecutiveServerErrors += 1;
            if (consecutiveServerErrors >= MAX_CONSECUTIVE_SERVER_ERRORS) {
              stopPolling();
              setRetryAfterSeconds(null);
              setPhase(classifyLoginError(error));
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

      // First attempt runs straight away: on the same-tab return from Plex the
      // PIN is usually already approved, and waiting 2s to find that out reads
      // as the app being slow.
      tickNow.current = () => {
        if (cancelled.current || inFlight.current) return;
        if (timer.current !== null) window.clearTimeout(timer.current);
        timer.current = null;
        void tick();
      };
      void tick();
    },
    [stopPolling],
  );

  // Coming back from the Plex window: check at once rather than on the next
  // two-second beat, so the app is signed in by the time it is on screen.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible" && !cancelled.current) tickNow.current?.();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  // A same-tab return from Plex lands on /auth/callback: claim immediately.
  useEffect(() => {
    if (onCallback) {
      setRetryAfterSeconds(null);
      setPhase("waiting");
      startPolling(true);
    }
  }, [startPolling, onCallback]);

  const signIn = useCallback(async () => {
    stopPolling();
    setAuthUrl(null);
    setRetryAfterSeconds(null);
    setPhase("waiting");
    try {
      const { auth_url } = await api.startLogin();
      setAuthUrl(auth_url);
      // The installed app signs in within its own window: Plex opens in the
      // app's in-app browser and its redirect comes straight back here, with
      // this app's cookies. Opening a new window would hand the approval to
      // Safari instead, which does not share them.
      if (isStandalone()) {
        onBeforeRedirectRef.current?.();
        window.location.href = auth_url;
        return;
      }
      // Not "noopener" in the features: with it, window.open always returns
      // null, which made the fallback below fire every time and open Plex in
      // this tab as well as the new one. Cutting the opener link by hand
      // keeps the same protection.
      const opened = window.open(auth_url, "_blank");
      if (!opened) {
        onBeforeRedirectRef.current?.();
        window.location.href = auth_url;
        return;
      }
      opened.opener = null;
      startPolling(false);
    } catch (error) {
      setRetryAfterSeconds(getLoginRetryAfterSeconds(error));
      setPhase(classifyLoginError(error));
    }
  }, [startPolling, stopPolling]);

  return { phase, authUrl, retryAfterSeconds, signIn, stopPolling, reset };
}
