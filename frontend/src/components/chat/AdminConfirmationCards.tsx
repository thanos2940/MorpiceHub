import type { ComponentType, ReactNode } from "react";
import { useTranslation } from "react-i18next";

import type { Confirmation } from "../ChatConfirmationCards";
import { localizeEscalationStatus } from "../../utils/widgetI18n";
import {
  CheckIcon,
  ClockIcon,
  SendIcon,
  ShieldIcon,
  UserIcon,
  WrenchIcon,
  XIcon,
} from "../Icons";
import { isKnownStuckReason, useStuckCopy } from "../StuckNotice";

export interface ConfirmationActionCardProps {
  tile: string;
  icon: ReactNode;
  title: string;
  blurb?: string;
  children: ReactNode;
}

export interface ConfirmationActionButtonsProps {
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
}

export interface AdminConfirmationCardsProps {
  confirmation: Confirmation;
  sending: boolean;
  isCoolingDown: boolean;
  isBusy: boolean;
  cardErrorNotice: ReactNode;
  offline: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  ActionCard: ComponentType<ConfirmationActionCardProps>;
  ActionButtons: ComponentType<ConfirmationActionButtonsProps>;
}

export function AdminConfirmationCards({
  confirmation,
  sending,
  isCoolingDown,
  isBusy,
  cardErrorNotice,
  offline,
  onConfirm,
  onCancel,
  ActionCard,
  ActionButtons,
}: AdminConfirmationCardsProps) {
  const { t } = useTranslation();
  const stuckCopy = useStuckCopy();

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
          <p className="line-clamp-2 break-words text-body font-medium text-label">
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
          onConfirm={onConfirm}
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
          <p className="line-clamp-2 break-words text-body font-medium text-label">{rem.title}</p>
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
          onConfirm={onConfirm}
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
          onConfirm={onConfirm}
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
          <p className="line-clamp-2 break-words text-body font-medium text-label">{inv.identifier}</p>
          {inv.email && <p className="break-words text-subhead text-label-2 [overflow-wrap:anywhere]">{inv.email}</p>}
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
          onConfirm={onConfirm}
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
          <p className="line-clamp-2 break-words text-body font-medium text-label">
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
          onConfirm={onConfirm}
          onCancel={onCancel}
        />
      </ActionCard>
    );
  }

  return null;
}

export default AdminConfirmationCards;
