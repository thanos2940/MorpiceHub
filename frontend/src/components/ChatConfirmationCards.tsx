import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import type {
  AdminApprovalConfirmation,
  AdminInviteUserConfirmation,
  AdminRemediateDownloadConfirmation,
  AdminReplyEscalationConfirmation,
  AdminRevertTimingConfirmation,
  ConfirmationKind,
  DownloadConfirmation,
  MediaCandidate,
  QuotaWarning,
  RemoveWatchlistConfirmation,
  RescueLeavingSoonConfirmation,
  SubtitleConfirmation,
  TimingConfirmation,
} from "../api";
import { useOptionalAuth } from "../auth";
import {
  formatCooldownDuration,
  isCooldownErrorCode,
  parseCooldownSeconds,
} from "../utils/chatErrors";
import { formatShortDate } from "../utils/dateFormat";
import { localizeEscalationStatus } from "../utils/widgetI18n";
import {
  AlertIcon,
  CheckIcon,
  ClockIcon,
  FilmIcon,
  RefreshIcon,
  SendIcon,
  ShieldIcon,
  Spinner,
  SubtitlesIcon,
  TrashIcon,
  UserIcon,
  WifiOffIcon,
  WrenchIcon,
  XIcon,
  ZapIcon,
} from "./Icons";
import { formatDaysLeft } from "../utils/statusMappers";
import { NotifyPrompt } from "./Notifications";
import { triggerInPlaceSignIn } from "./SessionExpiredBanner";
import { FadeImage } from "./FadeImage";
import { isKnownStuckReason, useStuckCopy } from "./StuckNotice";

export interface Confirmation {
  token: string;
  kind: ConfirmationKind;
  candidates?: MediaCandidate[];
  download?: DownloadConfirmation;
  subtitle?: SubtitleConfirmation;
  timing?: TimingConfirmation;
  remove?: RemoveWatchlistConfirmation;
  rescue?: RescueLeavingSoonConfirmation;
  quotaWarning?: QuotaWarning | null;
  /** After a subtitle request: this account has no device set up for notifications. */
  offerPush?: boolean;
  summary?: string;
  sessionCount?: number;
  activeStream?: {
    title?: string;
    player?: string;
    is_transcoding?: boolean;
  };
  approval?: AdminApprovalConfirmation;
  remediation?: AdminRemediateDownloadConfirmation;
  escalation?: AdminReplyEscalationConfirmation;
  invite?: AdminInviteUserConfirmation;
  revert?: AdminRevertTimingConfirmation;
  state: "pending" | "sending" | "reconciling" | "resolved" | "cancelled";
  outcome?: string;
  reconcileExhausted?: boolean;
  errorCode?: string;
  errorText?: string;
}

/** Shared frame for the three action cards the assistant can raise. */
function ActionCard({
  tile,
  icon,
  title,
  blurb,
  children,
}: {
  tile: string;
  icon: ReactNode;
  title: string;
  blurb?: string;
  children: ReactNode;
}) {
  return (
    <div className="rounded-card bg-surface p-4 animate-fade-up sm:p-5">
      <div className="flex items-start gap-3">
        <span className={`icon-tile h-10 w-10 rounded-[11px] ${tile}`}>{icon}</span>
        <div className="min-w-0 pt-0.5">
          <p className="text-body font-semibold text-label">{title}</p>
          {blurb && <p className="mt-0.5 text-subhead text-label-2">{blurb}</p>}
        </div>
      </div>
      {children}
    </div>
  );
}

function ConfirmationErrorNotice({
  code,
  rawMessage,
  remainingSeconds,
  initialCooldownSeconds,
  sessionExpired,
  disabled = false,
  onRetry,
}: {
  code?: string;
  rawMessage?: string;
  remainingSeconds: number;
  initialCooldownSeconds: number;
  sessionExpired: boolean;
  disabled?: boolean;
  onRetry?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const base = code ? code.split(":")[0] : "";
  const isCooldown = isCooldownErrorCode(code);
  const isCoolingDown = isCooldown && remainingSeconds > 0;
  const countdownLabel = formatCooldownDuration(remainingSeconds, i18n.language || "en");

  let text: string;
  if (isCooldown && remainingSeconds === 0 && initialCooldownSeconds > 0) {
    text = t("chat.errors.cooldown_ready");
  } else if (rawMessage) {
    text = rawMessage;
  } else if (base === "rate_limited") {
    text =
      remainingSeconds > 0
        ? t("chat.errors.rate_limited_countdown", { time: countdownLabel })
        : t("chat.errors.confirm_rate_limited");
  } else if (base === "assistant_rate_limited") {
    text =
      remainingSeconds > 0
        ? t("chat.errors.assistant_rate_limited_countdown", { time: countdownLabel })
        : t("chat.errors.assistant_rate_limited");
  } else if (base === "assistant_unavailable") {
    text =
      remainingSeconds > 0
        ? t("chat.errors.assistant_unavailable", { seconds: remainingSeconds })
        : t("chat.errors.assistant_unavailable_generic");
  } else if (base === "unauthorized") {
    text = sessionExpired
      ? t("chat.errors.unauthorized")
      : t("chat.errors.confirm_unauthorized_restored");
  } else if (base === "request_timeout") {
    text = t("common.requestTimeout");
  } else if (base === "offline") {
    text = t("common.offlineBanner");
  } else {
    text = t(`chat.errors.${base}`, { defaultValue: t("chat.errors.assistant_error") });
  }

  const showSignIn = base === "unauthorized" && sessionExpired;
  const showRetry = Boolean(onRetry) && !showSignIn;
  const retryLabel = isCoolingDown
    ? t("chat.errors.retryIn", { time: countdownLabel })
    : t("chat.errors.retryConfirmation");

  return (
    <div
      role="alert"
      className="mt-3 flex flex-col gap-3 rounded-[14px] border border-warning/25 bg-warning/[0.1] p-3.5"
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <AlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
        <p className="text-subhead text-label">{text}</p>
      </div>
      {(showRetry || showSignIn) && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {showRetry && (
            <button
              type="button"
              onClick={onRetry}
              disabled={disabled || isCoolingDown}
              className="btn btn-sm btn-tinted shrink-0 gap-1.5"
            >
              <RefreshIcon className="h-3.5 w-3.5" />
              <span>{retryLabel}</span>
            </button>
          )}
          {showSignIn && (
            <button
              type="button"
              onClick={() => {
                triggerInPlaceSignIn();
              }}
              className="btn btn-sm btn-filled shrink-0"
            >
              {t("chat.errors.signIn")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function ActionButtons({
  confirmLabel,
  sendingLabel,
  sending,
  disabled,
  cooldownDisabled,
  isBusy,
  errorNotice,
  offline = false,
  onConfirm,
  onCancel,
  confirmClass = "btn-filled",
  confirmIcon,
}: {
  confirmLabel: string;
  sendingLabel: string;
  sending: boolean;
  disabled?: boolean;
  cooldownDisabled?: boolean;
  isBusy?: boolean;
  errorNotice?: ReactNode;
  offline?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  confirmClass?: string;
  confirmIcon?: ReactNode;
}) {
  const { t } = useTranslation();
  const blockedByOffline = Boolean(offline) && !sending;
  const blockedByStream = Boolean(isBusy) && !sending;
  const statusNotice = blockedByOffline
    ? t("chat.confirm.offlineNotice")
    : blockedByStream
      ? t("chat.confirm.waitingForReply")
      : undefined;
  const cancelDisabled = sending || Boolean(isBusy) || Boolean(offline);
  const confirmDisabled =
    sending ||
    Boolean(disabled) ||
    Boolean(isBusy) ||
    Boolean(offline) ||
    Boolean(cooldownDisabled);
  return (
    <>
      {errorNotice}
      {statusNotice && (
        <p
          role="status"
          className="mt-3 flex items-center gap-1.5 px-1 text-footnote text-label-2"
        >
          {blockedByOffline ? (
            <WifiOffIcon className="h-3.5 w-3.5 shrink-0 text-label-3" />
          ) : (
            <ClockIcon className="h-3.5 w-3.5 shrink-0 text-label-3" />
          )}
          <span>{statusNotice}</span>
        </p>
      )}
      <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:items-stretch">
        <button
          type="button"
          onClick={onCancel}
          disabled={cancelDisabled}
          aria-label={statusNotice ? `${t("chat.confirm.cancel")} — ${statusNotice}` : undefined}
          className="btn btn-gray btn-wrap w-full sm:w-auto"
        >
          {t("chat.confirm.cancel")}
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={confirmDisabled}
          aria-label={statusNotice ? `${confirmLabel} — ${statusNotice}` : undefined}
          className={`btn btn-wrap w-full sm:min-w-0 sm:flex-1 ${confirmClass}`}
        >
          {sending ? <Spinner className="h-[18px] w-[18px] shrink-0" /> : confirmIcon}
          <span>{sending ? sendingLabel : confirmLabel}</span>
        </button>
      </div>
    </>
  );
}

export function ConfirmationCard({
  confirmation,
  username,
  isBusy = false,
  offline = false,
  onConfirm,
  onCancel,
  onCheckStatus,
}: {
  confirmation: Confirmation;
  username: string;
  isBusy?: boolean;
  offline?: boolean;
  onConfirm: (ratingKey?: string) => void;
  onCancel: () => void;
  onCheckStatus?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const auth = useOptionalAuth();
  const sessionExpired = Boolean(auth?.sessionExpired);
  const stuckCopy = useStuckCopy();
  const candidates = confirmation.candidates ?? [];
  const [selected, setSelected] = useState<string | undefined>(
    candidates.length === 1 ? candidates[0].rating_key : undefined,
  );
  const isCooldown = isCooldownErrorCode(confirmation.errorCode);
  const initialCooldownSeconds = useMemo(
    () => (isCooldown ? parseCooldownSeconds(confirmation.errorCode) : 0),
    [confirmation.errorCode, isCooldown],
  );
  const [cooldownState, setCooldownState] = useState(() => ({
    code: confirmation.errorCode,
    remaining: initialCooldownSeconds,
  }));
  const remainingSeconds =
    cooldownState.code === confirmation.errorCode
      ? cooldownState.remaining
      : initialCooldownSeconds;

  useEffect(() => {
    setCooldownState({
      code: confirmation.errorCode,
      remaining: initialCooldownSeconds,
    });
    if (initialCooldownSeconds <= 0) return;
    const deadline = Date.now() + initialCooldownSeconds * 1000;
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setCooldownState({ code: confirmation.errorCode, remaining: left });
      if (left <= 0) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [confirmation.errorCode, initialCooldownSeconds]);

  const isCoolingDown = isCooldown && remainingSeconds > 0;
  const radioRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const activeCandidateIndex = Math.max(
    0,
    candidates.findIndex((c) => c.rating_key === selected),
  );

  const moveFocusAndSelectCandidate = (targetIndex: number) => {
    const nextCandidate = candidates[targetIndex];
    if (!nextCandidate) return;
    setSelected(nextCandidate.rating_key);
    radioRefs.current[targetIndex]?.focus();
  };

  const handleCandidateKeyDown = (index: number) => (event: KeyboardEvent<HTMLButtonElement>) => {
    if (candidates.length === 0) return;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      moveFocusAndSelectCandidate((index + 1) % candidates.length);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      moveFocusAndSelectCandidate((index - 1 + candidates.length) % candidates.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveFocusAndSelectCandidate(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveFocusAndSelectCandidate(candidates.length - 1);
    }
  };

  if (confirmation.state === "cancelled") {
    return (
      <div className="space-y-2">
        {confirmation.errorText && (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-[14px] border border-warning/25 bg-warning/[0.1] p-3.5"
          >
            <AlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            <p className="text-subhead text-label">{confirmation.errorText}</p>
          </div>
        )}
        <div className="rounded-[18px] bg-fill px-4 py-3 text-subhead text-label-2">
          {confirmation.outcome || t("chat.confirm.cancelled")}
        </div>
      </div>
    );
  }

  if (confirmation.state === "reconciling") {
    const exhausted = Boolean(confirmation.reconcileExhausted);
    const offlineNotice = offline ? t("chat.confirm.offlineNotice") : undefined;
    return (
      <div
        role="status"
        className="rounded-card bg-surface p-4 animate-fade-up sm:p-5"
      >
        <div className="flex items-start gap-3">
          {exhausted ? (
            <span className="icon-tile tile-amber h-10 w-10 shrink-0 rounded-[11px] ring-1 ring-inset ring-warning/30">
              <AlertIcon className="h-5 w-5" />
            </span>
          ) : (
            <span className="icon-tile tile-blue h-10 w-10 shrink-0 rounded-[11px]">
              <Spinner className="h-[18px] w-[18px]" />
            </span>
          )}
          <div className="min-w-0 flex-1 pt-0.5">
            <p className="text-body font-semibold text-label">
              {exhausted
                ? t("chat.confirm.reconcilingExhaustedTitle")
                : t("chat.confirm.reconcilingTitle")}
            </p>
            <p className="mt-0.5 text-subhead text-label-2">
              {exhausted
                ? confirmation.outcome || t("chat.confirm.reconcilingExhausted")
                : confirmation.outcome || t("chat.confirm.reconcilingTimeout")}
            </p>
          </div>
        </div>
        {offlineNotice && (
          <p className="mt-3 flex items-center gap-1.5 px-1 text-footnote text-label-2">
            <WifiOffIcon className="h-3.5 w-3.5 shrink-0 text-label-3" />
            <span>{offlineNotice}</span>
          </p>
        )}
        {exhausted ? (
          <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <button
              type="button"
              onClick={onCancel}
              disabled={Boolean(isBusy || offline)}
              aria-label={offlineNotice ? `${t("chat.confirm.cancel")} — ${offlineNotice}` : undefined}
              className="btn btn-gray btn-wrap w-full sm:w-auto"
            >
              {t("chat.confirm.cancel")}
            </button>
            {onCheckStatus && (
              <button
                type="button"
                onClick={onCheckStatus}
                disabled={Boolean(offline)}
                aria-label={offlineNotice ? `${t("chat.confirm.checkStatus")} — ${offlineNotice}` : undefined}
                className="btn btn-filled btn-wrap w-full sm:w-auto"
              >
                {t("chat.confirm.checkStatus")}
              </button>
            )}
          </div>
        ) : (
          onCheckStatus && (
            <div className="mt-3 flex justify-end">
              <button
                type="button"
                onClick={onCheckStatus}
                disabled={Boolean(offline)}
                aria-label={offlineNotice ? `${t("chat.confirm.checkStatus")} — ${offlineNotice}` : undefined}
                className="btn btn-gray"
              >
                {t("chat.confirm.checkStatus")}
              </button>
            </div>
          )
        )}
      </div>
    );
  }

  if (confirmation.state === "resolved") {
    return (
      <>
        <div className="flex items-center gap-3 rounded-card bg-positive/[0.1] p-4 animate-fade-up">
          <span className="icon-tile tile-green">
            <CheckIcon className="h-[18px] w-[18px] [stroke-width:2.6]" />
          </span>
          <p className="min-w-0 flex-1 text-subhead font-medium text-label">
            {confirmation.outcome ||
              t("triage.reportSuccess")}
          </p>
        </div>
        {/* Right after asking for subtitles is when "tell me when they're
            ready" makes sense; the prompt hides itself on devices that can't. */}
        {confirmation.offerPush && (
          <div className="mt-3 [&>div]:mb-0">
            <NotifyPrompt show variant="subtitles" />
          </div>
        )}
      </>
    );
  }

  const sending = confirmation.state === "sending";
  const hasCardError = Boolean(confirmation.errorCode || confirmation.errorText);
  const requiresSelection = candidates.length > 0;
  const cardErrorNotice = hasCardError ? (
    <ConfirmationErrorNotice
      code={confirmation.errorCode}
      rawMessage={confirmation.errorText}
      remainingSeconds={remainingSeconds}
      initialCooldownSeconds={initialCooldownSeconds}
      sessionExpired={sessionExpired}
      disabled={sending || Boolean(isBusy) || offline || (requiresSelection && !selected)}
      onRetry={() => onConfirm(requiresSelection ? selected : undefined)}
    />
  ) : null;

  if (confirmation.kind === "contact_owner") {
    const detailRow = (labelText: string, value: ReactNode) => (
      <div className="px-3.5 py-2.5">
        <p className="text-footnote text-label-2">{labelText}</p>
        <p className="mt-0.5 text-subhead text-label [overflow-wrap:anywhere]">{value}</p>
      </div>
    );
    return (
      <ActionCard
        tile="tile-violet"
        icon={
          <SendIcon className="h-5 w-5" />
        }
        title={t("triage.reportCardTitle")}
        blurb={t("triage.reportCardBlurb")}
      >
        <div className="group-list mt-4 bg-surface-2">
          {detailRow(t("triage.reportUserLabel"), username)}
          {detailRow(
            t("triage.reportIssueLabel"),
            confirmation.summary ||
              t("triage.reportDefaultIssue", { defaultValue: "Technical playback difficulty" }),
          )}
          {detailRow(
            t("triage.reportDeviceLabel"),
            confirmation.activeStream
              ? `${confirmation.activeStream.title || t("triage.reportDefaultStream", { defaultValue: "Stream" })} · ${confirmation.activeStream.player || t("triage.reportDefaultPlayer", { defaultValue: "Player" })}`
              : t("triage.reportNoDevice"),
          )}
        </div>

        {(confirmation.sessionCount ?? 0) > 0 && (
          <p className="mt-3 flex items-center gap-1.5 px-1 text-footnote text-warning">
            <ZapIcon className="h-4 w-4 shrink-0 text-warning" />
            <span>{t("chat.confirm.withDiagnostics", { count: confirmation.sessionCount ?? 1 })}</span>
          </p>
        )}

        <ActionButtons
          confirmLabel={t("triage.reportSendBtn")}
          sendingLabel={t("triage.reportSendingBtn")}
          sending={sending}
          cooldownDisabled={isCoolingDown}
          isBusy={isBusy}
          errorNotice={cardErrorNotice}
          offline={offline}
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
          confirmClass="btn-filled"
          confirmIcon={
            <SendIcon className="h-[18px] w-[18px]" />
          }
        />
      </ActionCard>
    );
  }

  if (confirmation.kind === "download_media" && confirmation.download) {
    return (
      <DownloadConfirmationCard
        download={confirmation.download}
        sending={sending}
        cooldownDisabled={isCoolingDown}
        isBusy={isBusy}
        errorNotice={cardErrorNotice}
        offline={offline}
        onConfirm={() => onConfirm()}
        onCancel={onCancel}
      />
    );
  }

  if (confirmation.kind === "request_subtitles" && confirmation.subtitle) {
    return (
      <SubtitleConfirmationCard
        subtitle={confirmation.subtitle}
        sending={sending}
        cooldownDisabled={isCoolingDown}
        isBusy={isBusy}
        errorNotice={cardErrorNotice}
        offline={offline}
        onConfirm={() => onConfirm()}
        onCancel={onCancel}
      />
    );
  }

  if (confirmation.kind === "fix_subtitle_timing" && confirmation.timing) {
    return (
      <TimingConfirmationCard
        timing={confirmation.timing}
        sending={sending}
        cooldownDisabled={isCoolingDown}
        isBusy={isBusy}
        errorNotice={cardErrorNotice}
        offline={offline}
        onConfirm={() => onConfirm()}
        onCancel={onCancel}
      />
    );
  }

  if (confirmation.kind === "remove_from_watchlist" && confirmation.remove) {
    const rm = confirmation.remove;
    return (
      <ActionCard
        tile="tile-red"
        icon={<TrashIcon className="h-5 w-5 [stroke-width:2]" />}
        title={t("chat.confirm.removeWatchlistTitle")}
        blurb={t("chat.confirm.removeWatchlistBlurb")}
      >
        <TitleStrip poster={rm.thumb} title={rm.title} year={rm.year}>
          <p className="text-subhead text-label-2">
            {rm.media_type === "show" ? t("subtitles.show") : t("subtitles.movie")}
          </p>
        </TitleStrip>

        <ActionButtons
          confirmLabel={t("chat.confirm.removeWatchlistConfirm")}
          sendingLabel={t("chat.confirm.sending")}
          sending={sending}
          cooldownDisabled={isCoolingDown}
          isBusy={isBusy}
          errorNotice={cardErrorNotice}
          offline={offline}
          confirmClass="btn-destructive"
          confirmIcon={<TrashIcon className="h-[18px] w-[18px]" />}
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  if (confirmation.kind === "rescue_leaving_soon" && confirmation.rescue) {
    const r = confirmation.rescue;
    return (
      <ActionCard
        tile="tile-green"
        icon={<ShieldIcon className="h-5 w-5 [stroke-width:2]" />}
        title={t("chat.confirm.rescueTitle")}
        blurb={t("chat.confirm.rescueBlurb")}
      >
        <TitleStrip poster={r.poster ?? null} title={r.title} year={r.year ?? null}>
          <p className="text-subhead text-label-2">
            {[
              r.media_type === "show" ? t("subtitles.show") : t("subtitles.movie"),
              r.days_left != null ? formatDaysLeft(r.days_left, t) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </TitleStrip>

        <ActionButtons
          confirmLabel={t("chat.confirm.rescueConfirm")}
          sendingLabel={t("chat.confirm.sending")}
          sending={sending}
          cooldownDisabled={isCoolingDown}
          isBusy={isBusy}
          errorNotice={cardErrorNotice}
          offline={offline}
          confirmClass="btn-filled"
          confirmIcon={<CheckIcon className="h-[18px] w-[18px] [stroke-width:2.5]" />}
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  if (confirmation.kind === "admin_review_pulsarr_approval" && confirmation.approval) {
    const app = confirmation.approval;
    const isApprove = app.decision === "approve";
    return (
      <ActionCard
        tile={isApprove ? "tile-green" : "tile-red"}
        icon={<ShieldIcon className="h-5 w-5 [stroke-width:2]" />}
        title={
          isApprove
            ? t("chat.confirm.adminApproveTitle", { defaultValue: "Approve this request?" })
            : t("chat.confirm.adminRejectTitle", { defaultValue: "Reject this request?" })
        }
        blurb={
          app.requester
            ? t("chat.confirm.requestedBy", {
                user: app.requester,
                defaultValue: `Requested by ${app.requester}`,
              })
            : undefined
        }
      >
        <div className="mt-4 space-y-1 rounded-[16px] bg-surface-2 p-3.5">
          <p className="truncate text-body font-medium text-label">
            {app.title || app.request_id}
          </p>
          <p className="text-subhead text-label-2">
            {[
              app.media_type === "show" ? t("chat.widgets.show") : app.media_type ? t("chat.widgets.movie") : null,
              `#${app.request_id}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          {app.notes && (
            <p className="pt-1 text-footnote text-label-2">
              {t("chat.confirm.adminNotes", { defaultValue: "Notes" })}: {app.notes}
            </p>
          )}
        </div>

        <ActionButtons
          confirmLabel={
            isApprove
              ? t("chat.confirm.adminApproveConfirm", { defaultValue: "Approve request" })
              : t("chat.confirm.adminRejectConfirm", { defaultValue: "Reject request" })
          }
          sendingLabel={t("chat.confirm.sending")}
          sending={sending}
          cooldownDisabled={isCoolingDown}
          isBusy={isBusy}
          errorNotice={cardErrorNotice}
          offline={offline}
          confirmClass={isApprove ? "btn-filled" : "btn-destructive"}
          confirmIcon={
            isApprove ? (
              <CheckIcon className="h-[18px] w-[18px] [stroke-width:2.5]" />
            ) : (
              <XIcon className="h-[18px] w-[18px]" />
            )
          }
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  if (confirmation.kind === "admin_fix_stuck_download" && confirmation.remediation) {
    const rem = confirmation.remediation;
    const actionText =
      rem.action === "resume_torrent"
        ? t("chat.confirm.adminResumeAction", {
            defaultValue: "Resume the paused torrent in qBittorrent",
          })
        : rem.action === "reannounce_torrent"
          ? t("chat.confirm.adminReannounceAction", {
              defaultValue: "Reannounce torrent to trackers",
            })
          : t("chat.confirm.adminBlocklistAction", {
              defaultValue: "Blocklist current release and search for a new one",
            });
    const rawReason = typeof rem.reason === "string" ? rem.reason.trim() : "";
    const reasonText = rawReason
      ? isKnownStuckReason(rawReason)
        ? stuckCopy(rawReason).title
        : rawReason
      : null;
    return (
      <ActionCard
        tile="tile-amber"
        icon={<WrenchIcon className="h-5 w-5 [stroke-width:2]" />}
        title={t("chat.confirm.adminFixDownloadTitle", { defaultValue: "Fix stuck download?" })}
        blurb={actionText}
      >
        <div className="mt-4 space-y-1 rounded-[16px] bg-surface-2 p-3.5">
          <p className="truncate text-body font-medium text-label">{rem.title}</p>
          <p className="text-subhead text-label-2">
            {[
              rem.media_type === "show"
                ? t("chat.widgets.show")
                : rem.media_type
                  ? t("chat.widgets.movie")
                  : null,
              reasonText,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>

        <ActionButtons
          confirmLabel={t("chat.confirm.adminFixDownloadConfirm", { defaultValue: "Apply fix" })}
          sendingLabel={t("chat.confirm.sending")}
          sending={sending}
          cooldownDisabled={isCoolingDown}
          isBusy={isBusy}
          errorNotice={cardErrorNotice}
          offline={offline}
          confirmIcon={<WrenchIcon className="h-[18px] w-[18px]" />}
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  if (confirmation.kind === "admin_reply_escalation" && confirmation.escalation) {
    const esc = confirmation.escalation;
    const targetUser = esc.user || t("chat.widgets.unknownUser", { defaultValue: "User" });
    return (
      <ActionCard
        tile="tile-violet"
        icon={<SendIcon className="h-5 w-5 [stroke-width:2]" />}
        title={t("chat.confirm.adminReplyEscalationTitle", {
          user: targetUser,
          defaultValue: `Send reply to ${targetUser}?`,
        })}
        blurb={t("chat.confirm.adminReplyEscalationBlurb", {
          defaultValue: "Updates the report status and notifies them on their device.",
        })}
      >
        <div className="mt-4 space-y-2 rounded-[16px] bg-surface-2 p-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="tag tag-gray font-mono">#{esc.escalation_id}</span>
            <span className="tag tag-orange">{localizeEscalationStatus(esc.status, t)}</span>
          </div>
          {esc.summary && <p className="text-footnote text-label-2">{esc.summary}</p>}
          {esc.reply && (
            <p className="border-t border-sep pt-2 text-subhead text-label [overflow-wrap:anywhere]">
              {esc.reply}
            </p>
          )}
        </div>

        <ActionButtons
          confirmLabel={t("chat.confirm.adminReplyEscalationConfirm", { defaultValue: "Send reply" })}
          sendingLabel={t("chat.confirm.sending")}
          sending={sending}
          cooldownDisabled={isCoolingDown}
          isBusy={isBusy}
          errorNotice={cardErrorNotice}
          offline={offline}
          confirmIcon={<SendIcon className="h-[18px] w-[18px]" />}
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  if (confirmation.kind === "admin_invite_plex_user" && confirmation.invite) {
    const inv = confirmation.invite;
    return (
      <ActionCard
        tile="tile-blue"
        icon={<UserIcon className="h-5 w-5 [stroke-width:2]" />}
        title={t("chat.confirm.adminInviteTitle", { defaultValue: "Invite user to Plex?" })}
      >
        <div className="mt-4 space-y-2 rounded-[16px] bg-surface-2 p-3.5">
          <p className="truncate text-body font-medium text-label">{inv.identifier}</p>
          {inv.email && <p className="truncate text-subhead text-label-2">{inv.email}</p>}
          <div className="flex flex-wrap gap-1.5 pt-1">
            {inv.send_plex_invite && (
              <span className="tag tag-blue">
                {t("chat.confirm.adminInvitePlex", { defaultValue: "Plex server invite" })}
              </span>
            )}
            {inv.send_welcome_email && (
              <span className="tag tag-green">
                {t("chat.confirm.adminInviteEmail", { defaultValue: "Welcome email" })}
              </span>
            )}
          </div>
          {inv.libraries && inv.libraries.length > 0 && (
            <p className="pt-1 text-footnote text-label-2">
              {t("chat.confirm.adminInviteLibraries", { defaultValue: "Libraries" })}:{" "}
              {inv.libraries.join(", ")}
            </p>
          )}
        </div>

        <ActionButtons
          confirmLabel={t("chat.confirm.adminInviteConfirm", { defaultValue: "Send invite" })}
          sendingLabel={t("chat.confirm.sending")}
          sending={sending}
          cooldownDisabled={isCoolingDown}
          isBusy={isBusy}
          errorNotice={cardErrorNotice}
          offline={offline}
          confirmIcon={<SendIcon className="h-[18px] w-[18px]" />}
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  if (confirmation.kind === "admin_revert_subtitle_timing" && confirmation.revert) {
    const rev = confirmation.revert;
    const offsetStr =
      rev.offset_ms != null
        ? `${rev.offset_ms > 0 ? "+" : ""}${rev.offset_ms}`
        : "?";
    return (
      <ActionCard
        tile="tile-orange"
        icon={<ClockIcon className="h-5 w-5 [stroke-width:2]" />}
        title={t("chat.confirm.adminRevertTimingTitle", {
          defaultValue: "Revert subtitle timing shift?",
        })}
        blurb={t("chat.confirm.adminRevertTimingBlurb", {
          defaultValue: "Shifts the subtitle file back by the opposite offset for everyone.",
        })}
      >
        <div className="mt-4 space-y-1 rounded-[16px] bg-surface-2 p-3.5">
          <p className="truncate text-body font-medium text-label">
            {rev.title || `#${rev.audit_id}`}
          </p>
          {rev.season != null && rev.episode != null && (
            <p className="text-subhead text-label-2">
              {t("chat.confirm.timingEpisode", { season: rev.season, episode: rev.episode })}
            </p>
          )}
          <p className="text-footnote text-label-2">
            {t("chat.confirm.adminRevertOffset", {
              offset: offsetStr,
              user: rev.user || t("chat.widgets.unknownUser", { defaultValue: "User" }),
              defaultValue: `Original shift: ${offsetStr} ms (adjusted by ${rev.user || "user"})`,
            })}
          </p>
        </div>

        <ActionButtons
          confirmLabel={t("chat.confirm.adminRevertTimingConfirm", {
            defaultValue: "Revert timing",
          })}
          sendingLabel={t("chat.confirm.sending")}
          sending={sending}
          cooldownDisabled={isCoolingDown}
          isBusy={isBusy}
          errorNotice={cardErrorNotice}
          offline={offline}
          confirmIcon={<ClockIcon className="h-[18px] w-[18px]" />}
          onConfirm={() => onConfirm()}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  const quotaWarn = confirmation.quotaWarning;
  const showQuotaWarning = Boolean(
    quotaWarn && (quotaWarn.exceeded || quotaWarn.watchlist_cap_exceeded),
  );
  const resetText = formatShortDate(quotaWarn?.reset_date, i18n.language);

  return (
    <ActionCard
      tile="tile-green"
      icon={<FilmIcon className="h-5 w-5 [stroke-width:2]" />}
      title={t("chat.confirm.requestTitle")}
      blurb={t("chat.confirm.requestBlurb")}
    >
      {showQuotaWarning && quotaWarn && (
        <div className="mt-3 flex items-start gap-2.5 rounded-[14px] bg-warning/[0.12] p-3 ring-1 ring-inset ring-warning/25">
          <AlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1 text-footnote">
            <p className="font-semibold text-warning">{t("chat.confirm.quotaWarningTitle")}</p>
            <p className="mt-0.5 text-label-2">
              {quotaWarn.limit != null && (
                <>
                  {t("chat.confirm.quotaWarningUsage", {
                    used: quotaWarn.used,
                    limit: quotaWarn.limit,
                  })}{" "}
                </>
              )}
              {t("chat.confirm.quotaWarningBlurb")}
              {resetText && (
                <>
                  {" "}
                  {t("chat.confirm.quotaWarningReset", { date: resetText })}
                </>
              )}
            </p>
          </div>
        </div>
      )}

      {candidates.length > 1 && (
        <p className="group-header mt-4 px-1">{t("chat.confirm.pick")}</p>
      )}
      <div
        role="radiogroup"
        aria-label={t("chat.confirm.pick")}
        className={`group-list bg-surface-2 ${candidates.length > 1 ? "" : "mt-4"}`}
      >
        {candidates.map((candidate, index) => {
          const active = selected === candidate.rating_key;
          return (
            <button
              key={candidate.rating_key}
              ref={(el) => {
                radioRefs.current[index] = el;
              }}
              type="button"
              role="radio"
              aria-checked={active}
              tabIndex={index === activeCandidateIndex ? 0 : -1}
              onClick={() => setSelected(candidate.rating_key)}
              onKeyDown={handleCandidateKeyDown(index)}
              className="row row-press gap-3.5 py-3"
            >
              {candidate.thumb ? (
                <FadeImage
                  src={candidate.thumb}
                  className="h-[60px] w-10 rounded-lg ring-1 ring-white/10"
                />
              ) : (
                <span className="flex h-[60px] w-10 shrink-0 items-center justify-center rounded-lg bg-fill-2 text-label-3">
                  <FilmIcon className="h-5 w-5" />
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-body font-medium text-label">
                  {candidate.title}
                </span>
                <span className="block text-subhead text-label-2">
                  {[
                    candidate.year,
                    candidate.media_type === "show"
                      ? t("chat.widgets.show")
                      : t("chat.widgets.movie"),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                {candidate.summary && (
                  <span className="mt-0.5 line-clamp-1 text-footnote text-label-3">
                    {candidate.summary}
                  </span>
                )}
              </span>
              <span
                className={[
                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-all duration-300 ease-spring",
                  active ? "scale-100 bg-accent text-accent-on" : "ring-[1.5px] ring-inset ring-label-3",
                ].join(" ")}
              >
                {active && <CheckIcon className="h-3.5 w-3.5 [stroke-width:3]" />}
              </span>
            </button>
          );
        })}
      </div>

      <ActionButtons
        confirmLabel={t("chat.confirm.requestConfirm")}
        sendingLabel={t("chat.confirm.sending")}
        sending={sending}
        disabled={!selected}
        cooldownDisabled={isCoolingDown}
        isBusy={isBusy}
        errorNotice={cardErrorNotice}
        offline={offline}
        onConfirm={() => onConfirm(selected)}
        onCancel={onCancel}
      />
    </ActionCard>
  );
}

function DownloadConfirmationCard({
  download,
  sending,
  cooldownDisabled,
  isBusy,
  errorNotice,
  offline = false,
  onConfirm,
  onCancel,
}: {
  download: DownloadConfirmation;
  sending: boolean;
  cooldownDisabled?: boolean;
  isBusy?: boolean;
  errorNotice?: ReactNode;
  offline?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const isShow = download.media_type === "show";
  const scope = isShow
    ? download.episode != null && download.season != null
      ? t("chat.confirm.downloadEpisode", { season: download.season, episode: download.episode })
      : download.season != null
        ? t("chat.confirm.downloadSeason", { season: download.season })
        : t("chat.confirm.downloadSeries")
    : t("chat.confirm.downloadMovie");
  const again = download.in_library;

  return (
    <ActionCard
      tile="tile-blue"
      icon={<FilmIcon className="h-5 w-5 [stroke-width:2]" />}
      title={again ? t("chat.confirm.downloadTitleAgain") : t("chat.confirm.downloadTitleNew")}
      blurb={again ? t("chat.confirm.downloadBlurbAgain") : t("chat.confirm.downloadBlurbNew")}
    >
      <div className="mt-4 rounded-[16px] bg-surface-2 p-3.5">
        <p className="truncate text-body font-medium text-label">
          {download.title}
          {download.year ? ` (${download.year})` : ""}
        </p>
        <p className="text-subhead text-label-2">{scope}</p>
      </div>

      <ActionButtons
        confirmLabel={again ? t("chat.confirm.downloadConfirmAgain") : t("chat.confirm.downloadConfirmNew")}
        sendingLabel={t("chat.confirm.sending")}
        sending={sending}
        cooldownDisabled={cooldownDisabled}
        isBusy={isBusy}
        errorNotice={errorNotice}
        offline={offline}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    </ActionCard>
  );
}

function SubtitleConfirmationCard({
  subtitle,
  sending,
  cooldownDisabled,
  isBusy,
  errorNotice,
  offline = false,
  onConfirm,
  onCancel,
}: {
  subtitle: SubtitleConfirmation;
  sending: boolean;
  cooldownDisabled?: boolean;
  isBusy?: boolean;
  errorNotice?: ReactNode;
  offline?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const count = subtitle.episodes?.length ?? 0;
  const skipped = Object.values(subtitle.skipped ?? {}).reduce((sum, n) => sum + n, 0);
  const isShow = subtitle.media_type === "show" && subtitle.season != null;
  const redo = Boolean(subtitle.retranslate);
  const wholeShow = Boolean(subtitle.whole_show);

  const scope = wholeShow
    ? t("chat.confirm.subtitleWholeShow", { count: subtitle.total ?? 0 })
    : isShow
      ? t("chat.confirm.subtitleEpisodes", { season: subtitle.season, count })
      : t("chat.confirm.subtitleMovie");
  const detail = wholeShow
    ? (subtitle.seasons ?? [])
        .map((s) => `${t("subtitles.season", { season: s.season })} (${s.episodes})`)
        .join(" · ")
    : isShow && count > 0
      ? (subtitle.episodes ?? []).map((n) => `E${String(n).padStart(2, "0")}`).join(" · ")
      : "";

  // What a retranslation will do beyond "translate again", one quiet line each.
  const notes: string[] = [];
  if (redo && (subtitle.replaces_other ?? 0) > 0) {
    notes.push(t("chat.confirm.subtitleRedoReplaces", { count: subtitle.replaces_other }));
  }
  if (redo && (subtitle.beside_embedded ?? 0) > 0) notes.push(t("chat.confirm.subtitleRedoBeside"));
  if (redo && (subtitle.gaps ?? 0) > 0) notes.push(t("chat.confirm.subtitleRedoGaps", { count: subtitle.gaps }));
  if (redo && wholeShow) notes.push(t("chat.confirm.subtitleRedoShowNote"));
  if (skipped > 0) notes.push(t("chat.confirm.subtitleSkipped", { count: skipped }));

  return (
    <ActionCard
      tile="tile-orange"
      icon={<SubtitlesIcon className="h-5 w-5 [stroke-width:2]" />}
      title={redo ? t("chat.confirm.subtitleRedoTitle") : t("chat.confirm.subtitleTitle")}
      blurb={redo ? t("chat.confirm.subtitleRedoBlurb") : t("chat.confirm.subtitleBlurb")}
    >
      <TitleStrip poster={subtitle.poster} title={subtitle.title} year={subtitle.year}>
        <p className="text-subhead text-label-2">{scope}</p>
        {detail && (
          <p className="mt-0.5 line-clamp-2 font-mono text-footnote text-label-3">{detail}</p>
        )}
      </TitleStrip>

      {notes.length > 0 && (
        <ul className="mt-2.5 space-y-1 px-1">
          {notes.map((note) => (
            <li key={note} className="text-footnote text-label-2">
              {note}
            </li>
          ))}
        </ul>
      )}

      <ActionButtons
        confirmLabel={redo ? t("chat.confirm.subtitleRedoConfirm") : t("chat.confirm.subtitleConfirm")}
        sendingLabel={t("chat.confirm.sending")}
        sending={sending}
        cooldownDisabled={cooldownDisabled}
        isBusy={isBusy}
        errorNotice={errorNotice}
        offline={offline}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    </ActionCard>
  );
}

/** Poster, title and a line or two about what the card will act on. */
function TitleStrip({
  poster,
  title,
  year,
  children,
}: {
  poster: string | null;
  title: string;
  year: number | null;
  children: ReactNode;
}) {
  return (
    <div className="mt-4 flex items-center gap-3.5 rounded-[16px] bg-surface-2 p-3">
      {poster ? (
        <FadeImage src={poster} className="h-[60px] w-10 rounded-lg ring-1 ring-white/10" />
      ) : (
        <span className="flex h-[60px] w-10 shrink-0 items-center justify-center rounded-lg bg-fill-2 text-label-3">
          <FilmIcon className="h-5 w-5" />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate text-body font-medium text-label">
          {title}
          {year ? ` (${year})` : ""}
        </p>
        {children}
      </div>
    </div>
  );
}

/** 1500 → "1,5 s" in Greek, "1.5 s" in English. */
function formatSeconds(ms: number, language: string): string {
  const seconds = Math.abs(ms) / 1000;
  const text = new Intl.NumberFormat(language.startsWith("el") ? "el-GR" : "en-GB", {
    maximumFractionDigits: 2,
  }).format(seconds);
  return language.startsWith("el") ? `${text} δευτ.` : `${text} s`;
}

function TimingConfirmationCard({
  timing,
  sending,
  cooldownDisabled,
  isBusy,
  errorNotice,
  offline = false,
  onConfirm,
  onCancel,
}: {
  timing: TimingConfirmation;
  sending: boolean;
  cooldownDisabled?: boolean;
  isBusy?: boolean;
  errorNotice?: ReactNode;
  offline?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t, i18n } = useTranslation();
  const amount = formatSeconds(timing.amount_ms, i18n.language);
  // Subtitles that came early are shown later, and the other way round.
  const change =
    timing.direction === "early"
      ? t("chat.confirm.timingLater", { amount })
      : t("chat.confirm.timingEarlier", { amount });

  return (
    <ActionCard
      tile="tile-orange"
      icon={<ClockIcon className="h-5 w-5 [stroke-width:2]" />}
      title={t("chat.confirm.timingTitle")}
      blurb={t("chat.confirm.timingBlurb")}
    >
      <TitleStrip poster={timing.poster} title={timing.title} year={timing.year}>
        {timing.season != null && timing.episode != null && (
          <p className="text-subhead text-label-2">
            {t("chat.confirm.timingEpisode", { season: timing.season, episode: timing.episode })}
          </p>
        )}
        <p className="mt-0.5 text-subhead font-medium text-accent-text">{change}</p>
      </TitleStrip>

      <p className="mt-2.5 px-1 text-footnote text-label-2">{t("chat.confirm.timingAfter")}</p>

      <ActionButtons
        confirmLabel={t("chat.confirm.timingConfirm")}
        sendingLabel={t("chat.confirm.sending")}
        sending={sending}
        cooldownDisabled={cooldownDisabled}
        isBusy={isBusy}
        errorNotice={errorNotice}
        offline={offline}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    </ActionCard>
  );
}

export default ConfirmationCard;
