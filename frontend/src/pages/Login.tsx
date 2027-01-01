import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate } from "react-router-dom";

import { useAuth } from "../auth";
import { AlertIcon, BookIcon, CheckIcon, PulseDots } from "../components/Icons";
import { BrandMark } from "../components/Layout";
import { useLiveAnnouncer } from "../components/LiveAnnouncer";
import { Segmented } from "../components/Segmented";
import { type PlexSignInPhase, usePlexSignIn } from "../hooks/usePlexSignIn";
import { useTransitionFocus } from "../hooks/useTransitionFocus";

export {
  MAX_CONSECUTIVE_SERVER_ERRORS,
  isServerErrorStatus,
  isOfflineLoginError,
  isUnavailableLoginError,
  isImmediateStopLoginError,
  getLoginRetryAfterSeconds,
  classifyLoginError,
  classifyBadRequestPhase,
} from "../hooks/usePlexSignIn";

export function isAuthCallbackPath(pathname: string): boolean {
  return pathname.endsWith("/auth/callback");
}

export function getWaitingMessageKey(
  onCallback: boolean,
  authUrl: string | null,
): "login.completingCallback" | "login.openedTab" {
  return onCallback || !authUrl ? "login.completingCallback" : "login.openedTab";
}

export default function LoginPage() {
  const { t, i18n } = useTranslation();
  const { refresh, sessionExpired, offline } = useAuth();
  const [retrying, setRetrying] = useState(false);
  const { announce } = useLiveAnnouncer();
  const location = useLocation();
  const navigate = useNavigate();
  const [onCallback, setOnCallback] = useState(() =>
    isAuthCallbackPath(location.pathname),
  );
  const {
    phase,
    authUrl,
    retryAfterSeconds,
    retrySecondsLeft,
    signIn: startSignIn,
    reset,
  } = usePlexSignIn({ refresh, onCallback });
  const signInButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const handoffButtonRef = useRef<HTMLButtonElement>(null);
  const prevPhaseRef = useRef<PlexSignInPhase>(phase);
  const { captureTrigger, scheduleFocus } = useTransitionFocus();

  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";

  const resetCallbackState = useCallback(() => {
    setOnCallback(false);
    if (isAuthCallbackPath(location.pathname)) {
      navigate("/login", { replace: true });
    }
  }, [location.pathname, navigate]);

  const cancelSignIn = useCallback(() => {
    captureTrigger();
    reset();
    resetCallbackState();
  }, [captureTrigger, reset, resetCallbackState]);

  const handleRetry = useCallback(async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await refresh();
    } finally {
      setRetrying(false);
    }
  }, [refresh, retrying]);

  const signIn = useCallback(async () => {
    if (offline) return;
    captureTrigger();
    resetCallbackState();
    await startSignIn();
  }, [offline, captureTrigger, resetCallbackState, startSignIn]);

  useEffect(() => {
    if (!offline && phase === "offline") {
      reset();
    }
  }, [offline, phase, reset]);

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

  // On screen the wait counts down; what is spoken is the full wait, once.
  // `retryAfterSeconds` holds still, so ticks never reach the live region.
  const unavailableMessage =
    retrySecondsLeft !== null && retrySecondsLeft > 0
      ? t("login.serverUnavailableRetry", { seconds: retrySecondsLeft })
      : t("login.serverUnavailable");
  const unavailableAnnouncement =
    retryAfterSeconds !== null && retryAfterSeconds > 0
      ? t("login.serverUnavailableRetry", { seconds: retryAfterSeconds })
      : t("login.serverUnavailable");

  useEffect(() => {
    if (phase === "waiting") {
      announce(t("login.connecting"), "polite");
      return;
    }
    if (phase === "denied") {
      announce(t("login.denied"), "assertive");
      return;
    }
    if (phase === "failed") {
      announce(t("login.failed"), "assertive");
      return;
    }
    if (phase === "maintenance") {
      announce(t("login.maintenance"), "assertive");
      return;
    }
    if (phase === "unavailable" && !offline) {
      announce(unavailableAnnouncement, "assertive");
      return;
    }
    if (phase === "handoff") {
      announce(`${t("login.handoffTitle")}. ${t("login.handoffBody")}`, "polite");
      return;
    }
    if (sessionExpired && phase === "idle") {
      announce(t("login.sessionExpired"), "assertive");
    }
  }, [phase, offline, sessionExpired, unavailableAnnouncement, t, announce]);

  return (
    <div className="mx-auto flex min-h-full w-full max-w-md shrink-0 flex-col px-6 pb-[calc(var(--safe-bottom)+24px)] pt-[calc(var(--nav-safe-top,var(--safe-top))+24px)] sm:py-12">
      <div className="my-auto w-full">
      {/* Welcome */}
      <div className="dot-field-halo relative flex flex-col items-center py-4 text-center">
        <BrandMark size={84} />
        <h1 className="mt-5 text-large font-bold text-label sm:mt-7">
          Morpice<span className="text-accent-text">Hub</span>
        </h1>
        <p className="mt-2 text-title3 font-semibold text-label">{t("login.tagline")}</p>
        <p className="mt-3 max-w-sm text-body text-label-2">{t("login.blurb")}</p>
      </div>

      {/* Actions, within thumb reach */}
      <div className="mt-8 w-full animate-fade-up [animation-delay:80ms] sm:mt-10">
        {sessionExpired && phase === "idle" && (
          <div className="mb-4 flex gap-3 rounded-[16px] bg-warning/[0.1] p-4 text-left animate-fade-down">
            <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
            <p className="text-subhead text-label">{t("login.sessionExpired")}</p>
          </div>
        )}

        {phase === "denied" && (
          <div className="mb-4 flex gap-3 rounded-[16px] bg-danger/[0.1] p-4 text-left animate-fade-down">
            <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-danger" />
            <p className="text-subhead text-label">{t("login.denied")}</p>
          </div>
        )}

        {phase === "failed" && (
          <div className="mb-4 flex gap-3 rounded-[16px] bg-warning/[0.1] p-4 text-left animate-fade-down">
            <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
            <p className="text-subhead text-label">{t("login.failed")}</p>
          </div>
        )}

        {phase === "maintenance" && (
          <div className="mb-4 flex gap-3 rounded-[16px] bg-warning/[0.1] p-4 text-left animate-fade-down">
            <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
            <p className="text-subhead text-label">{t("login.maintenance")}</p>
          </div>
        )}

        {phase === "unavailable" && !offline && (
          <div className="mb-4 flex gap-3 rounded-[16px] bg-warning/[0.1] p-4 text-left animate-fade-down">
            <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
            <p className="text-subhead tabular-nums text-label">{unavailableMessage}</p>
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
              disabled={offline}
              className="btn btn-lg btn-gray mt-6 w-full"
            >
              {t("login.signInHere")}
            </button>
          </div>
        ) : phase === "waiting" ? (
          <div className="flex flex-col items-center gap-3 text-center">
            <div className="flex items-center gap-2.5 py-2 text-body font-semibold text-label">
              <PulseDots className="text-accent-text" />
              <span className="chat-thinking-label">{t("login.connecting")}</span>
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
            {offline ? (
              <button
                ref={signInButtonRef}
                type="button"
                onClick={() => void handleRetry()}
                disabled={retrying}
                className="btn btn-lg btn-gray w-full"
              >
                <span>{t("common.retry")}</span>
              </button>
            ) : (
              <button
                ref={signInButtonRef}
                type="button"
                onClick={() => void signIn()}
                className="btn btn-lg btn-filled sheen w-full"
              >
                <svg viewBox="0 0 24 24" className="h-4 w-4 fill-current" aria-hidden="true">
                  <path d="M8 5l11 7-11 7z" />
                </svg>
                <span>{t("login.signIn")}</span>
              </button>
            )}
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
          className="mx-auto mt-6 max-w-[280px]"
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
    </div>
  );
}
