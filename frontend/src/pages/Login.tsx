import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate } from "react-router-dom";

import { api, ApiError, NetworkError, PIN_PENDING, RequestTimeoutError } from "../api";
import { useAuth } from "../auth";
import { AlertIcon, BookIcon, CheckIcon, Spinner } from "../components/Icons";
import { BrandMark } from "../components/Layout";
import { Segmented } from "../components/Segmented";
import { useTransitionFocus } from "../hooks/useTransitionFocus";
import { isStandalone } from "../utils/platform";

// "handoff": Plex approved the sign-in in a browser that did not start it —
// typically Safari, when the sign-in began in the home-screen app. The app
// itself completes the login; this window only needs to say so.
type Phase = "idle" | "waiting" | "denied" | "failed" | "unavailable" | "handoff";

const POLL_INTERVAL = 2000;
const POLL_TIMEOUT = 5 * 60 * 1000;
export const MAX_CONSECUTIVE_SERVER_ERRORS = 3;

export function isServerErrorStatus(status: number): boolean {
  return status >= 500 && status < 600;
}

export function isUnavailableLoginError(error: unknown): boolean {
  return (
    error instanceof NetworkError ||
    error instanceof RequestTimeoutError ||
    (error instanceof ApiError && isServerErrorStatus(error.status))
  );
}

export function classifyLoginError(error: unknown): "unavailable" | "failed" {
  return isUnavailableLoginError(error) ? "unavailable" : "failed";
}

export function isAuthCallbackPath(pathname: string): boolean {
  return pathname.endsWith("/auth/callback");
}

export function classifyBadRequestPhase(allowHandoff: boolean): "handoff" | "failed" {
  return allowHandoff ? "handoff" : "failed";
}

export function getWaitingMessageKey(
  onCallback: boolean,
  authUrl: string | null,
): "login.completingCallback" | "login.openedTab" {
  return onCallback || !authUrl ? "login.completingCallback" : "login.openedTab";
}

export default function LoginPage() {
  const { t, i18n } = useTranslation();
  const { refresh, sessionExpired } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [phase, setPhase] = useState<Phase>("idle");
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [onCallback, setOnCallback] = useState(() =>
    isAuthCallbackPath(location.pathname),
  );
  const timer = useRef<number | null>(null);
  const cancelled = useRef(false);
  const inFlight = useRef(false);
  const tickNow = useRef<(() => void) | null>(null);
  const signInButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const handoffButtonRef = useRef<HTMLButtonElement>(null);
  const prevPhaseRef = useRef<Phase>(phase);
  const { captureTrigger, scheduleFocus } = useTransitionFocus();

  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";

  const stopPolling = useCallback(() => {
    cancelled.current = true;
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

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
          // PIN_PENDING: the user has not approved in Plex yet. Keep waiting.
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
              // No sign-in in progress *here*. Landing on the callback like
              // that means another window (the installed app) started it.
              stopPolling();
              setPhase(classifyBadRequestPhase(allowHandoff));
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
    [refresh, stopPolling],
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

  const resetCallbackState = useCallback(() => {
    setOnCallback(false);
    setAuthUrl(null);
    if (isAuthCallbackPath(location.pathname)) {
      navigate("/login", { replace: true });
    }
  }, [location.pathname, navigate]);

  const cancelSignIn = useCallback(() => {
    captureTrigger();
    stopPolling();
    resetCallbackState();
    setPhase("idle");
  }, [captureTrigger, resetCallbackState, stopPolling]);

  // A same-tab return from Plex lands on /auth/callback: claim immediately.
  useEffect(() => {
    if (onCallback) {
      setPhase("waiting");
      startPolling(true);
    }
  }, [startPolling, onCallback]);

  const signIn = useCallback(async () => {
    captureTrigger();
    stopPolling();
    resetCallbackState();
    setPhase("waiting");
    try {
      const { auth_url } = await api.startLogin();
      setAuthUrl(auth_url);
      // The installed app signs in within its own window: Plex opens in the
      // app's in-app browser and its redirect comes straight back here, with
      // this app's cookies. Opening a new window would hand the approval to
      // Safari instead, which does not share them.
      if (isStandalone()) {
        window.location.href = auth_url;
        return;
      }
      // Not "noopener" in the features: with it, window.open always returns
      // null, which made the fallback below fire every time and open Plex in
      // this tab as well as the new one. Cutting the opener link by hand
      // keeps the same protection.
      const opened = window.open(auth_url, "_blank");
      if (!opened) {
        window.location.href = auth_url;
        return;
      }
      opened.opener = null;
      startPolling(false);
    } catch (error) {
      setPhase(classifyLoginError(error));
    }
  }, [captureTrigger, resetCallbackState, startPolling, stopPolling]);

  useEffect(() => {
    const prevPhase = prevPhaseRef.current;
    prevPhaseRef.current = phase;
    if (prevPhase === phase) return;

    const target =
      phase === "waiting"
        ? cancelButtonRef
        : phase === "handoff"
          ? handoffButtonRef
          : signInButtonRef;

    scheduleFocus(target, {
      // Exiting `waiting` asynchronously (timeout, error, denied, handoff)
      // unmounts Cancel; allow focus recovery when focus dropped to body.
      allowFocusLost: prevPhase === "waiting",
    });
  }, [phase, scheduleFocus]);

  return (
    <div className="mx-auto flex min-h-full w-full max-w-md flex-col px-6 pb-[calc(var(--safe-bottom)+24px)] pt-[calc(var(--nav-safe-top,var(--safe-top))+40px)] sm:justify-center sm:py-12">
      {/* Welcome */}
      <div className="flex flex-1 flex-col items-center justify-center text-center sm:flex-none">
        <BrandMark size={84} />
        <h1 className="mt-7 text-large font-bold text-label">
          Morpice<span className="text-accent-text">Hub</span>
        </h1>
        <p className="mt-2 text-title3 font-semibold text-label">{t("login.tagline")}</p>
        <p className="mt-3 max-w-sm text-body text-label-2">{t("login.blurb")}</p>
      </div>

      {/* Actions, within thumb reach */}
      <div className="mt-10 w-full animate-fade-up [animation-delay:80ms]">
        {sessionExpired && phase === "idle" && (
          <div role="alert" className="mb-4 flex gap-3 rounded-[16px] bg-warning/[0.1] p-4 text-left animate-fade-down">
            <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
            <p className="text-subhead text-label">{t("login.sessionExpired")}</p>
          </div>
        )}

        {phase === "denied" && (
          <div role="alert" className="mb-4 flex gap-3 rounded-[16px] bg-danger/[0.1] p-4 text-left animate-fade-down">
            <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-danger" />
            <p className="text-subhead text-label">{t("login.denied")}</p>
          </div>
        )}

        {phase === "failed" && (
          <div role="alert" className="mb-4 flex gap-3 rounded-[16px] bg-warning/[0.1] p-4 text-left animate-fade-down">
            <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
            <p className="text-subhead text-label">{t("login.failed")}</p>
          </div>
        )}

        {phase === "unavailable" && (
          <div role="alert" className="mb-4 flex gap-3 rounded-[16px] bg-warning/[0.1] p-4 text-left animate-fade-down">
            <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
            <p className="text-subhead text-label">{t("login.serverUnavailable")}</p>
          </div>
        )}

        {phase === "handoff" ? (
          <div className="flex flex-col items-center text-center animate-fade-up">
            <span className="flex h-14 w-14 items-center justify-center rounded-full tile-green">
              <CheckIcon className="h-7 w-7 [stroke-width:2.4]" />
            </span>
            <h2 className="mt-4 text-title3 font-semibold text-label">{t("login.handoffTitle")}</h2>
            <p className="mt-2 text-body text-label-2">{t("login.handoffBody")}</p>
            <button
              ref={handoffButtonRef}
              type="button"
              onClick={() => void signIn()}
              className="btn btn-lg btn-gray mt-6 w-full"
            >
              {t("login.signInHere")}
            </button>
          </div>
        ) : phase === "waiting" ? (
          <div role="status" aria-live="polite" className="flex flex-col items-center gap-3 text-center">
            <div className="flex items-center gap-2.5 py-2 text-body font-semibold text-label">
              <Spinner className="h-5 w-5 text-accent-text" />
              <span>{t("login.connecting")}</span>
            </div>
            <p className="text-subhead text-label-2">
              {t(getWaitingMessageKey(onCallback, authUrl))}
            </p>
            {authUrl && (
              <a
                href={authUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-lg btn-gray mt-2 w-full"
              >
                {t("login.openPlexAgain")}
              </a>
            )}
            <button
              ref={cancelButtonRef}
              type="button"
              onClick={cancelSignIn}
              className="btn btn-plain"
            >
              {t("login.cancel")}
            </button>
          </div>
        ) : (
          <>
            <button
              ref={signInButtonRef}
              type="button"
              onClick={() => void signIn()}
              className="btn btn-lg btn-filled w-full"
            >
              <svg viewBox="0 0 24 24" className="h-4 w-4 fill-current" aria-hidden="true">
                <path d="M8 5l11 7-11 7z" />
              </svg>
              <span>{t("login.signIn")}</span>
            </button>
            <p className="mt-3 px-4 text-center text-footnote text-label-2">
              {t("login.freeAccountNote")}
            </p>
          </>
        )}

        <div className="mt-6 flex justify-center">
          <Link to="/guides" className="btn btn-plain max-w-full">
            <BookIcon className="h-5 w-5 shrink-0" />
            <span className="text-body">{t("login.guestGuides")}</span>
          </Link>
        </div>

        <Segmented
          className="mx-auto mt-6 max-w-[260px]"
          label={t("account.language")}
          value={lang}
          onChange={(code) => void i18n.changeLanguage(code)}
          options={[
            { value: "el", label: "Ελληνικά" },
            { value: "en", label: "English" },
          ]}
        />
      </div>
    </div>
  );
}
