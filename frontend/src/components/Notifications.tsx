import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../api";
import { useAppConfig } from "../appConfig";
import { findNextFocusableSibling, useTransitionFocus } from "../hooks/useTransitionFocus";
import { isIOS, isStandalone } from "../utils/platform";
import { disablePush, enablePush, getPushState, syncPush, type PushState } from "../utils/push";
import { AlertIcon, BellIcon, ChevronRight, PhoneIcon, SendIcon, Spinner } from "./Icons";
import { useLiveAnnouncer } from "./LiveAnnouncer";
import { Switch } from "./Switch";

const PROMPT_DISMISSED_KEY = "morpice_push_prompt_dismissed";

export function getDeniedCopyKey(): "push.denied" | "push.deniedDesktop" {
  return isIOS() && isStandalone() ? "push.denied" : "push.deniedDesktop";
}

/** Profile → Notifications: the switch, what it gets you, and a test. */
export function NotificationSettings({
  onRequestInstall,
}: {
  onRequestInstall?: () => void;
} = {}) {
  const { t } = useTranslation();
  const { owner_name: owner } = useAppConfig();
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    const refresh = () => void getPushState({ heal: true }).then(setState);
    refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  const toggle = async (next: boolean) => {
    setBusy(true);
    setNote(null);
    try {
      setState(next ? await enablePush() : await disablePush());
    } catch {
      setNote(t(next ? "push.failed" : "push.disableFailed"));
      setState(await getPushState());
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async () => {
    setBusy(true);
    setNote(null);
    try {
      let res = await api.pushTest();
      if (!res.delivered) {
        await syncPush({ force: true });
        res = await api.pushTest();
      }
      setNote(res.delivered > 0 ? t("push.testSent") : t("push.testFailed"));
    } catch {
      setNote(t("push.testFailed"));
    } finally {
      setBusy(false);
    }
  };

  const unavailable = state === "unsupported" || state === "needs-install" || state === "denied";
  const footer =
    state === "needs-install"
      ? t("push.needsInstall")
      : state === "denied"
        ? t(getDeniedCopyKey())
        : state === "unsupported"
          ? t("push.unsupported")
          : t("push.about", { owner });

  return (
    <section>
      <h2 className="group-header">{t("push.title")}</h2>
      <div className="group-list group-list-icons">
        <div className="row">
          <span className="icon-tile tile-red">
            <BellIcon className="h-[18px] w-[18px] [stroke-width:2]" />
          </span>
          <span className="min-w-0 flex-1 text-body text-label">{t("push.toggle")}</span>
          {state === null ? (
            <Spinner className="h-5 w-5 text-label-3" />
          ) : (
            <Switch
              checked={state === "on"}
              disabled={busy || unavailable}
              onChange={(next) => void toggle(next)}
              label={t("push.toggle")}
            />
          )}
        </div>
        {state === "on" && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void sendTest()}
            className="row row-press disabled:opacity-50"
          >
            <span className="icon-tile tile-gray">
              <SendIcon className="h-[17px] w-[17px] [stroke-width:2]" />
            </span>
            <span className="min-w-0 flex-1 text-body text-accent-text">{t("push.test")}</span>
          </button>
        )}
        {state === "needs-install" && onRequestInstall && (
          <button
            type="button"
            onClick={onRequestInstall}
            className="row row-press"
          >
            <span className="icon-tile tile-orange">
              <PhoneIcon className="h-[18px] w-[18px] [stroke-width:2]" />
            </span>
            <span className="min-w-0 flex-1 text-body text-accent-text">{t("account.installApp")}</span>
            <ChevronRight className="h-5 w-5 shrink-0 text-label-3" />
          </button>
        )}
      </div>
      <p className="group-footer" aria-live="polite">
        {note ?? footer}
      </p>
    </section>
  );
}

function readDismissed(): boolean {
  try {
    return localStorage.getItem(PROMPT_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * The permission question, asked where it makes sense: right after someone
 * has something to wait for. Only shown to devices that can say yes, and
 * "Not now" is remembered.
 */
export function NotifyPrompt({
  show,
  variant,
  compact = false,
  fallbackFocusRef,
}: {
  show: boolean;
  variant: "requests" | "subtitles";
  compact?: boolean;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const { announce } = useLiveAnnouncer();
  const [state, setState] = useState<PushState | null>(null);
  const [dismissed, setDismissed] = useState(readDismissed);
  const [busy, setBusy] = useState(false);
  const [hasError, setHasError] = useState(false);
  const [failedAttempt, setFailedAttempt] = useState(false);
  const [deniedFromPrompt, setDeniedFromPrompt] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const enableButtonRef = useRef<HTMLButtonElement>(null);
  const dismissButtonRef = useRef<HTMLButtonElement>(null);
  const { captureTrigger, scheduleFocus } = useTransitionFocus();

  useEffect(() => {
    if (!show || dismissed) return;
    let active = true;
    void getPushState().then((next) => {
      if (!active) return;
      setState(next);
      if (next === "on") {
        setHasError(false);
        setFailedAttempt(false);
        setDeniedFromPrompt(false);
      }
    });
    return () => {
      active = false;
    };
  }, [show, dismissed]);

  useEffect(() => {
    if (!show || dismissed || !deniedFromPrompt || state !== "denied") return;
    let active = true;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      void getPushState({ heal: true }).then((next) => {
        if (!active) return;
        setState(next);
        if (next !== "denied") {
          setDeniedFromPrompt(false);
          setHasError(false);
          setFailedAttempt(false);
        }
      });
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [show, dismissed, deniedFromPrompt, state]);

  const showDenied = state === "denied" && deniedFromPrompt;
  const showPrompt = state === "off" || (hasError && state !== "on" && state !== "denied");

  if (!show || dismissed || (!showPrompt && !showDenied)) return null;

  const dismiss = () => {
    captureTrigger();
    const nextSibling = findNextFocusableSibling(cardRef.current);
    try {
      localStorage.setItem(PROMPT_DISMISSED_KEY, "1");
    } catch {
      /* per-device convenience only */
    }
    setDismissed(true);
    scheduleFocus([fallbackFocusRef, nextSibling]);
  };

  const dismissDenied = () => {
    captureTrigger();
    const nextSibling = findNextFocusableSibling(cardRef.current);
    setDeniedFromPrompt(false);
    scheduleFocus([fallbackFocusRef, nextSibling]);
  };

  const handleEnable = async () => {
    captureTrigger();
    const nextSibling = findNextFocusableSibling(cardRef.current);
    setBusy(true);
    setHasError(false);
    try {
      const next = await enablePush();
      setState(next);
      if (next === "denied") {
        setDeniedFromPrompt(true);
        setFailedAttempt(false);
        announce(t(getDeniedCopyKey()), "polite");
        scheduleFocus(dismissButtonRef);
      } else {
        setDeniedFromPrompt(false);
        setFailedAttempt(false);
        if (next === "on" || next === "unsupported" || next === "needs-install") {
          scheduleFocus([fallbackFocusRef, nextSibling]);
        } else {
          scheduleFocus(enableButtonRef);
        }
      }
    } catch {
      const next = await getPushState();
      setState(next);
      if (next === "denied") {
        setDeniedFromPrompt(true);
        setHasError(false);
        setFailedAttempt(false);
        announce(t(getDeniedCopyKey()), "polite");
        scheduleFocus(dismissButtonRef);
      } else {
        setHasError(true);
        setFailedAttempt(true);
        announce(t("push.failed"), "assertive");
        scheduleFocus(enableButtonRef);
      }
    } finally {
      setBusy(false);
    }
  };

  if (compact && !showDenied) {
    return (
      <div
        ref={cardRef}
        className="mt-4 flex flex-wrap items-center justify-between gap-2.5 rounded-[16px] bg-surface px-3.5 py-2.5 ring-1 ring-inset ring-white/[0.06] animate-fade-up"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <BellIcon className="h-4 w-4 shrink-0 text-accent-text [stroke-width:2]" />
          <div className="min-w-0">
            <p className="text-footnote font-medium text-label">{t("push.promptTitle")}</p>
            {hasError && (
              <p className="mt-0.5 flex items-center gap-1 text-caption font-medium text-danger-text">
                <AlertIcon className="h-3.5 w-3.5 shrink-0" />
                <span>{t("push.failed")}</span>
              </p>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            ref={enableButtonRef}
            type="button"
            disabled={busy}
            onClick={() => void handleEnable()}
            className="btn btn-sm btn-tinted"
          >
            {busy && <Spinner className="h-4 w-4" />}
            <span>{failedAttempt ? t("push.retry") : t("push.enable")}</span>
          </button>
          <button type="button" onClick={dismiss} className="btn btn-plain text-footnote text-label-2">
            {t("push.later")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={cardRef}
      className="mb-4 flex items-start gap-3 rounded-card bg-surface p-4 animate-fade-up"
    >
      <span className={`icon-tile mt-0.5 ${showDenied ? "tile-gray" : "tile-orange"}`}>
        <BellIcon className="h-[18px] w-[18px] [stroke-width:2]" />
      </span>
      <div className="min-w-0 flex-1">
        {showDenied ? (
          <>
            <p className="text-body font-medium text-label">{t("push.deniedTitle")}</p>
            <p className="mt-0.5 text-subhead text-label-2">
              {t(getDeniedCopyKey())}
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-1">
              <button
                ref={dismissButtonRef}
                type="button"
                onClick={dismissDenied}
                className="btn btn-sm btn-gray"
              >
                {t("push.dismiss")}
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="text-body font-medium text-label">{t("push.promptTitle")}</p>
            <p className="mt-0.5 text-subhead text-label-2">
              {variant === "subtitles" ? t("push.promptSubsBody") : t("push.promptBody")}
            </p>
            {hasError && (
              <p className="mt-2 flex items-start gap-1.5 text-footnote font-medium text-danger-text">
                <AlertIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{t("push.failed")}</span>
              </p>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button
                ref={enableButtonRef}
                type="button"
                disabled={busy}
                onClick={() => void handleEnable()}
                className="btn btn-sm btn-filled"
              >
                {busy && <Spinner className="h-4 w-4" />}
                <span>{failedAttempt ? t("push.retry") : t("push.enable")}</span>
              </button>
              <button type="button" onClick={dismiss} className="btn btn-plain text-label-2">
                {t("push.later")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
