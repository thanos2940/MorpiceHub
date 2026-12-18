import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { api } from "../api";
import { useAppConfig } from "../appConfig";
import { disablePush, enablePush, getPushState, syncPush, type PushState } from "../utils/push";
import { BellIcon, ChevronRight, PhoneIcon, SendIcon, Spinner } from "./Icons";
import { Switch } from "./Switch";

const PROMPT_DISMISSED_KEY = "morpice_push_prompt_dismissed";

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
        await syncPush();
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
        ? t("push.denied")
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
}: {
  show: boolean;
  variant: "requests" | "subtitles";
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<PushState | null>(null);
  const [dismissed, setDismissed] = useState(readDismissed);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (show && !dismissed) void getPushState().then(setState);
  }, [show, dismissed]);

  if (!show || dismissed || state !== "off") return null;

  const dismiss = () => {
    try {
      localStorage.setItem(PROMPT_DISMISSED_KEY, "1");
    } catch {
      /* per-device convenience only */
    }
    setDismissed(true);
  };

  return (
    <div className="mb-4 flex items-start gap-3 rounded-card bg-surface p-4 animate-fade-up">
      <span className="icon-tile tile-orange mt-0.5">
        <BellIcon className="h-[18px] w-[18px] [stroke-width:2]" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-body font-medium text-label">{t("push.promptTitle")}</p>
        <p className="mt-0.5 text-subhead text-label-2">
          {variant === "subtitles" ? t("push.promptSubsBody") : t("push.promptBody")}
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-1">
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                setState(await enablePush());
              } catch {
                setState(await getPushState());
              } finally {
                setBusy(false);
              }
            }}
            className="btn btn-sm btn-filled"
          >
            {busy && <Spinner className="h-4 w-4" />}
            <span>{t("push.enable")}</span>
          </button>
          <button type="button" onClick={dismiss} className="btn btn-sm btn-plain text-label-2">
            {t("push.later")}
          </button>
        </div>
      </div>
    </div>
  );
}
