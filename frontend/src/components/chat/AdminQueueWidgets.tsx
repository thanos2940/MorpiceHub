import { useState } from "react";
import { useTranslation } from "react-i18next";

import type { ChatWidget } from "../../api";
import {
  mergeEscalationState,
  type ResolvedEscalationState,
} from "../../utils/chatWidgets";
import { formatShortDate } from "../../utils/dateFormat";
import { ChatActionButton } from "../ChatBusyContext";
import { BellIcon, CheckIcon, ShieldIcon, XIcon } from "../Icons";
import { Poster } from "../Poster";

export type AdminApprovalsData = Extract<ChatWidget, { kind: "admin_approvals" }>;
export type AdminEscalationsData = Extract<ChatWidget, { kind: "admin_escalations" }>;
export type AdminQueueWidgetData = AdminApprovalsData | AdminEscalationsData;

export function AdminApprovalsWidget({
  widget,
  onActionPrompt,
  resolvedApprovalIds,
  disabled = false,
}: {
  widget: AdminApprovalsData;
  onActionPrompt?: (prompt: string) => void;
  resolvedApprovalIds?: ReadonlySet<string>;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const items = widget.items ?? [];
  const [announcement, setAnnouncement] = useState("");

  const handleDecision = (
    item: AdminApprovalsData["items"][number],
    decision: "approve" | "reject",
  ) => {
    if (!onActionPrompt) return;
    const promptKey =
      decision === "approve" ? "chat.widgets.approvePrompt" : "chat.widgets.rejectPrompt";
    const actionLabel =
      decision === "approve"
        ? t("chat.widgets.approve", { defaultValue: "Approve" })
        : t("chat.widgets.reject", { defaultValue: "Reject" });
    setAnnouncement(
      t("chat.widgets.approvalActionSent", {
        action: actionLabel,
        title: item.title,
        defaultValue: `Prepared ${actionLabel} for ${item.title}.`,
      }),
    );
    onActionPrompt(
      t(promptKey, {
        id: item.id,
        title: item.title,
        defaultValue:
          decision === "approve"
            ? `Approve Pulsarr request ${item.id} for "${item.title}".`
            : `Reject Pulsarr request ${item.id} for "${item.title}".`,
      }),
    );
  };

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="icon-tile tile-amber">
            <ShieldIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="min-w-0 break-words text-body font-semibold text-label">
            {t("chat.widgets.adminApprovalsTitle", { defaultValue: "Pending approvals" })}
          </h2>
        </div>
        <span className="tag tag-amber tabular-nums">{items.length}</span>
      </div>

      <p
        role="status"
        aria-live="polite"
        className={announcement ? "mt-2.5 text-footnote text-positive" : "sr-only"}
      >
        {announcement}
      </p>

      {widget.configured === false ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.approvalsNotConfigured", {
            defaultValue: "Pulsarr is not configured on this server.",
          })}
        </p>
      ) : items.length === 0 ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.noPendingApprovals", {
            defaultValue: "No pending approvals right now.",
          })}
        </p>
      ) : (
        <ul className="group-list mt-3 bg-surface-2">
          {items.map((item, idx) => {
            const itemKey = item.id || `${item.title}-${idx}`;
            const requester = item.username || item.requester;
            const isResolved = Boolean(
              item.id != null && resolvedApprovalIds?.has(String(item.id)),
            );
            const approveText = t("chat.widgets.approve", { defaultValue: "Approve" });
            const rejectText = t("chat.widgets.reject", { defaultValue: "Reject" });

            return (
              <li key={itemKey} className="px-3.5 py-3">
                <div className="flex items-start gap-3">
                  <Poster
                    src={item.thumb}
                    alt={item.title}
                    className="h-14 w-10 rounded-md"
                    iconClassName="h-5 w-5"
                  />

                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 break-words text-subhead font-semibold text-label" title={item.title}>
                      {item.title}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className="tag tag-gray">
                        {item.media_type === "movie"
                          ? t("chat.widgets.movie")
                          : t("chat.widgets.show")}
                      </span>
                      {requester && <span className="text-footnote text-label-2">{requester}</span>}
                      {item.reason && <span className="tag tag-amber">{item.reason}</span>}
                      {isResolved && (
                        <span className="tag tag-green">
                          {t("chat.widgets.approvalResolved", { defaultValue: "Handled" })}
                        </span>
                      )}
                    </div>
                    {item.notes && (
                      <p className="mt-1 text-footnote text-label-3">{item.notes}</p>
                    )}
                  </div>
                </div>

                {onActionPrompt && (
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <ChatActionButton
                      type="button"
                      disabled={disabled || isResolved}
                      onClick={() => handleDecision(item, "approve")}
                      aria-label={`${approveText} — ${item.title}`}
                      className="btn min-h-[44px] btn-filled gap-1.5 px-3.5 text-footnote"
                    >
                      <CheckIcon className="h-3.5 w-3.5 [stroke-width:2.5]" />
                      <span>{approveText}</span>
                    </ChatActionButton>
                    <ChatActionButton
                      type="button"
                      disabled={disabled || isResolved}
                      onClick={() => handleDecision(item, "reject")}
                      aria-label={`${rejectText} — ${item.title}`}
                      className="btn min-h-[44px] btn-destructive-tinted gap-1.5 px-3.5 text-footnote"
                    >
                      <XIcon className="h-3.5 w-3.5" />
                      <span>{rejectText}</span>
                    </ChatActionButton>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function AdminEscalationsWidget({
  widget,
  onActionPrompt,
  resolvedEscalations,
  disabled = false,
}: {
  widget: AdminEscalationsData;
  onActionPrompt?: (prompt: string) => void;
  resolvedEscalations?: ReadonlyMap<string, ResolvedEscalationState>;
  disabled?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";
  const items = widget.items ?? [];

  const statusTagClass = (status: string) => {
    const s = status.toLowerCase();
    if (s === "resolved") return "tag-green";
    if (s === "acknowledged") return "tag-blue";
    return "tag-amber";
  };

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="icon-tile tile-violet">
            <BellIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="min-w-0 break-words text-body font-semibold text-label">
            {t("chat.widgets.adminEscalationsTitle", { defaultValue: "User escalations" })}
          </h2>
        </div>
        <span className="tag bg-violet/[0.16] text-violet tabular-nums">{items.length}</span>
      </div>

      {items.length === 0 ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.noEscalations", { defaultValue: "No user escalations found." })}
        </p>
      ) : (
        <ul className="group-list mt-3 bg-surface-2">
          {items.map((item) => {
            const { status: effectiveStatus, adminReply, isResolved } = mergeEscalationState(
              item,
              resolvedEscalations,
            );
            const createdText = formatShortDate(item.created_at, lang);
            const statusLabel = t(`chat.widgets.escalationStatus.${effectiveStatus.toLowerCase()}`, {
              defaultValue: effectiveStatus,
            });
            return (
              <li key={item.id} className="px-3.5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 max-w-full items-baseline gap-2">
                    <span className="shrink-0 font-mono text-caption text-label-3">#{item.id}</span>
                    <span className="min-w-0 break-words text-subhead font-semibold text-label [overflow-wrap:anywhere]">
                      {item.user}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {createdText && <span className="text-caption text-label-3">{createdText}</span>}
                    <span className={`tag ${statusTagClass(effectiveStatus)}`}>{statusLabel}</span>
                  </div>
                </div>

                <p className="mt-1.5 text-footnote text-label-2">{item.summary}</p>

                {adminReply && (
                  <p className="mt-1.5 rounded-lg bg-fill px-2.5 py-1.5 text-caption text-label-2">
                    {adminReply}
                  </p>
                )}

                {onActionPrompt && !isResolved && (
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <ChatActionButton
                      type="button"
                      disabled={disabled}
                      onClick={() =>
                        onActionPrompt(
                          t("chat.widgets.replyEscalationPrompt", {
                            id: item.id,
                            user: item.user,
                            defaultValue: `Draft a reply to escalation #${item.id} from ${item.user}.`,
                          }),
                        )
                      }
                      className="btn min-h-[44px] btn-tinted gap-1.5 px-3.5 text-footnote"
                    >
                      <span>{t("chat.widgets.replyEscalation", { defaultValue: "Reply" })}</span>
                    </ChatActionButton>
                    <ChatActionButton
                      type="button"
                      disabled={disabled}
                      onClick={() =>
                        onActionPrompt(
                          t("chat.widgets.resolveEscalationPrompt", {
                            id: item.id,
                            user: item.user,
                            defaultValue: `Resolve escalation #${item.id} from ${item.user} and notify them.`,
                          }),
                        )
                      }
                      className="btn min-h-[44px] btn-filled gap-1.5 px-3.5 text-footnote"
                    >
                      <CheckIcon className="h-3.5 w-3.5 [stroke-width:2.5]" />
                      <span>{t("chat.widgets.resolveEscalation", { defaultValue: "Resolve" })}</span>
                    </ChatActionButton>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export default function AdminQueueWidget({
  widget,
  onActionPrompt,
  resolvedApprovalIds,
  resolvedEscalations,
  disabled = false,
}: {
  widget: AdminQueueWidgetData;
  onActionPrompt?: (prompt: string) => void;
  resolvedApprovalIds?: ReadonlySet<string>;
  resolvedEscalations?: ReadonlyMap<string, ResolvedEscalationState>;
  disabled?: boolean;
}) {
  if (widget.kind === "admin_approvals") {
    return (
      <AdminApprovalsWidget
        widget={widget}
        onActionPrompt={onActionPrompt}
        resolvedApprovalIds={resolvedApprovalIds}
        disabled={disabled}
      />
    );
  }
  return (
    <AdminEscalationsWidget
      widget={widget}
      onActionPrompt={onActionPrompt}
      resolvedEscalations={resolvedEscalations}
      disabled={disabled}
    />
  );
}
