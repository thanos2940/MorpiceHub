import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import {
  api,
  ApiError,
  type PlaybackSession,
} from "../api";
import { useOptionalAuth } from "../auth";
import { classifyChatActionError, type ChatActionErrorCode } from "../utils/chatErrors";
import { AlertIcon, DiscordIcon, SendIcon, Spinner, XIcon, ZapIcon } from "./Icons";
import { triggerInPlaceSignIn } from "./SessionExpiredBanner";
import { Sheet } from "./Sheet";

const REPORT_ERROR_STATUS_KEYS: Readonly<Record<number, string>> = {
  400: "invalid_summary",
  404: "conversation_not_found",
  422: "invalid_summary",
  429: "rate_limited",
};

export function resolveReportIssueError(
  err: unknown,
  t: TFunction,
  options?: { sessionExpired?: boolean },
): string {
  const code = classifyChatActionError(err, {
    fallbackCode: "report_send_failed",
    conversationScoped: true,
  });

  if (code === "request_timeout") {
    return t("common.requestTimeout");
  }
  if (code === "offline") {
    return t("common.offlineBanner");
  }
  if (code === "unauthorized") {
    return options?.sessionExpired === false
      ? t("chat.errors.unauthorized_restored")
      : t("chat.errors.unauthorized");
  }
  if (err instanceof ApiError) {
    const errorCode = err.errorCode?.trim();
    if (errorCode) {
      const localized = t(`triage.reportErrors.${errorCode}`, { defaultValue: "" });
      if (localized) {
        return localized;
      }
    }
    if (code === "conversation_not_found") {
      return t("triage.reportErrors.conversation_not_found", {
        defaultValue: t("chat.errors.conversation_not_found"),
      });
    }
    const statusKey = REPORT_ERROR_STATUS_KEYS[err.status];
    if (statusKey) {
      return t(`triage.reportErrors.${statusKey}`, {
        defaultValue: t("triage.reportSendFailed"),
      });
    }
    return t("triage.reportSendFailed");
  }
  return t("triage.reportSendFailed");
}

export interface ReportIssueResult {
  ok: boolean;
  message: string;
  conversation_id: number | null;
}

export interface ReportIssueContext {
  title: string;
  badge?: ReactNode;
  error?: string | null;
}

interface DiagnosticsPreview {
  severity?: string;
  session_count?: number;
  active_stream?: {
    title?: string;
    player?: string;
    is_transcoding?: boolean;
  } | null;
}

export interface ReportIssueSheetProps {
  open: boolean;
  onClose: () => void;
  onSubmitted: (result: ReportIssueResult) => void;
  username: string;
  ownerName: string;
  discordConfigured: boolean;
  conversationId: number | null;
  initialSummary: string;
  fallbackSession?: PlaybackSession | null;
  context?: ReportIssueContext | null;
  description?: string;
  placeholder?: string;
  onSubmit?: (summary: string) => Promise<ReportIssueResult>;
  requestKey?: number;
}

export default function ReportIssueSheet({
  open,
  onClose,
  onSubmitted,
  username,
  ownerName,
  discordConfigured,
  conversationId,
  initialSummary,
  fallbackSession,
  context,
  description,
  placeholder,
  onSubmit,
  requestKey = 0,
}: ReportIssueSheetProps) {
  const { t } = useTranslation();
  const auth = useOptionalAuth();
  const sessionExpired = auth?.sessionExpired ?? false;
  const titleId = useId();
  const descId = useId();
  const inputId = useId();
  const hintId = useId();

  const [summary, setSummary] = useState(initialSummary);
  const [preview, setPreview] = useState<DiagnosticsPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<ChatActionErrorCode | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const initialSummaryRef = useRef(initialSummary);
  initialSummaryRef.current = initialSummary;
  const fallbackSessionRef = useRef(fallbackSession);
  fallbackSessionRef.current = fallbackSession;
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!open) return;

    setSummary(initialSummaryRef.current);
    setError(null);
    setErrorCode(null);
    submittingRef.current = false;
    setSubmitting(false);
    setLoadingPreview(true);
    setPreview(null);

    const controller = new AbortController();
    api
      .escalationPreview(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setPreview(data);
        setLoadingPreview(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        const fallback = fallbackSessionRef.current;
        if (fallback) {
          setPreview({
            session_count: 1,
            active_stream: {
              title: fallback.title,
              player: fallback.player,
            },
          });
        } else {
          setPreview({ session_count: 0, active_stream: null });
        }
        setLoadingPreview(false);
      });

    return () => {
      controller.abort();
    };
  }, [open, requestKey]);

  const trimmedSummary = summary.trim();
  const canSubmit = trimmedSummary.length > 0 && !submitting;

  const handleClose = () => {
    if (submitting || submittingRef.current) return;
    onClose();
  };

  const handleSubmit = async () => {
    if (!canSubmit || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    setErrorCode(null);
    try {
      const resp = onSubmit
        ? await onSubmit(trimmedSummary)
        : await api.submitEscalation(trimmedSummary, conversationId);
      submittingRef.current = false;
      setSubmitting(false);
      onSubmitted(resp);
    } catch (err) {
      submittingRef.current = false;
      setSubmitting(false);
      setErrorCode(
        classifyChatActionError(err, {
          fallbackCode: "report_send_failed",
          conversationScoped: true,
        }),
      );
      setError(resolveReportIssueError(err, t));
    }
  };

  const activeStream = preview?.active_stream;
  const sessionCount = preview?.session_count ?? 0;
  const deviceAndStreamValue = loadingPreview
    ? t("triage.reportDiagnosticsLoading")
    : activeStream
      ? `${activeStream.title || t("triage.discordDefaultStream")} · ${activeStream.player || t("triage.discordDefaultPlayer")}`
      : t("triage.discordNoDevice");

  const titleText = discordConfigured
    ? t("triage.discordCardTitle", { owner: ownerName })
    : t("triage.reportCardTitle", { owner: ownerName });
  const blurbText =
    description ||
    (discordConfigured
      ? t("triage.discordCardBlurb", { owner: ownerName })
      : t("triage.reportCardBlurb", { owner: ownerName }));
  const isUnauthorizedError = errorCode === "unauthorized";
  const showSignIn = isUnauthorizedError && sessionExpired;
  const displayedError = isUnauthorizedError
    ? auth && !sessionExpired
      ? t("chat.errors.unauthorized_restored")
      : t("chat.errors.unauthorized")
    : error;

  return (
    <Sheet
      open={open}
      onClose={handleClose}
      hideClose
      ariaLabelledBy={titleId}
      ariaDescribedBy={descId}
      header={
        <div className="flex items-start gap-3 pt-3 sm:pt-4">
          <span className="icon-tile tile-violet h-10 w-10 rounded-[11px]">
            {discordConfigured ? (
              <DiscordIcon className="h-5 w-5" />
            ) : (
              <SendIcon className="h-5 w-5" />
            )}
          </span>
          <div className="min-w-0 flex-1 pt-0.5">
            <h2 id={titleId} className="text-title3 font-bold text-label">
              {titleText}
            </h2>
            <p id={descId} className="mt-0.5 text-subhead text-label-2">
              {blurbText}
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={handleClose}
            aria-label={t("common.close")}
            className="-mr-1 -mt-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-full active:scale-90 disabled:opacity-40"
          >
            <span className="flex h-8 w-8 items-center justify-center rounded-full bg-fill-2 text-label-2">
              <XIcon className="h-4 w-4 [stroke-width:2.4]" />
            </span>
          </button>
        </div>
      }
      footer={
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-stretch">
          <button
            type="button"
            disabled={submitting}
            onClick={handleClose}
            className="btn btn-gray btn-wrap w-full sm:w-auto"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            className="btn btn-filled btn-wrap w-full sm:min-w-0 sm:flex-1"
          >
            {submitting ? (
              <>
                <Spinner className="h-[18px] w-[18px] shrink-0" />
                <span>{t("triage.discordSendingBtn", { owner: ownerName })}</span>
              </>
            ) : (
              <>
                {discordConfigured ? (
                  <DiscordIcon className="h-[18px] w-[18px] shrink-0" />
                ) : (
                  <SendIcon className="h-[18px] w-[18px] shrink-0" />
                )}
                <span>{t("triage.discordSendBtn", { owner: ownerName })}</span>
              </>
            )}
          </button>
        </div>
      }
    >
      <div className="mt-4 space-y-3.5">
        {context && (
          <div className="rounded-[12px] bg-fill px-3.5 py-2.5 text-footnote text-label-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-label [overflow-wrap:anywhere]">
                {context.title}
              </span>
              {context.badge}
            </div>
            {context.error && (
              <p className="mt-1.5 text-danger [overflow-wrap:anywhere]">{context.error}</p>
            )}
          </div>
        )}

        <div>
          <label
            htmlFor={inputId}
            className="mb-1.5 block text-footnote font-medium text-label-2"
          >
            {t("triage.discordIssueLabel")}
          </label>
          <textarea
            ref={textareaRef}
            id={inputId}
            rows={3}
            maxLength={2000}
            value={summary}
            disabled={submitting}
            onChange={(e) => {
              setSummary(e.target.value);
              if (error) {
                setError(null);
                setErrorCode(null);
              }
            }}
            placeholder={placeholder || t("triage.reportIssuePlaceholder")}
            aria-describedby={trimmedSummary.length === 0 ? hintId : undefined}
            className="field resize-none text-subhead leading-relaxed"
          />
          {trimmedSummary.length === 0 && (
            <p id={hintId} className="mt-1.5 px-1 text-caption text-label-3">
              {t("triage.reportIssueHint")}
            </p>
          )}
        </div>

        <div className="group-list">
          <div className="px-3.5 py-2.5">
            <p className="text-footnote text-label-2">{t("triage.discordUserLabel")}</p>
            <p className="mt-0.5 text-subhead text-label [overflow-wrap:anywhere]">{username}</p>
          </div>
          <div className="px-3.5 py-2.5">
            <p className="text-footnote text-label-2">{t("triage.discordDeviceLabel")}</p>
            <p className="mt-0.5 text-subhead text-label [overflow-wrap:anywhere]">
              {deviceAndStreamValue}
            </p>
          </div>
        </div>

        {sessionCount > 0 && (
          <p className="flex items-center gap-1.5 px-1 text-footnote text-warning">
            <ZapIcon className="h-4 w-4 shrink-0 text-warning" />
            <span>{t("chat.confirm.withDiagnostics", { count: sessionCount })}</span>
          </p>
        )}

        {displayedError && (
          <div
            role="alert"
            className="flex flex-col gap-3 rounded-[14px] bg-danger/[0.1] px-3.5 py-3 text-left text-subhead text-label animate-fade-down"
          >
            <div className="flex items-start gap-2.5">
              <AlertIcon className="mt-0.5 h-[18px] w-[18px] shrink-0 text-danger" />
              <span>{displayedError}</span>
            </div>
            {showSignIn && (
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => {
                    triggerInPlaceSignIn();
                  }}
                  className="btn btn-sm btn-filled shrink-0"
                >
                  {t("chat.errors.signIn")}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </Sheet>
  );
}
