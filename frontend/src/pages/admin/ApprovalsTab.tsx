import { memo, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";

import { api, type AdminApprovalItem } from "../../api";
import { EmptyState } from "../../components/EmptyState";
import { AlertIcon, CheckIcon, Spinner, XIcon } from "../../components/Icons";
import { Poster } from "../../components/Poster";
import { ServiceStatusNotice } from "../../components/ServiceStatusNotice";
import type { ToastData } from "../../components/Toast";
import { resolveAdminError } from "../../utils/adminLocalization";
import { formatDateTime } from "./adminFormatters";
import type { PendingAdminConfirm } from "./types";

export interface ApprovalsTabProps {
  approvals: AdminApprovalItem[];
  approvalsConfigured: boolean;
  approvalsMaintenance?: boolean;
  retrying?: boolean;
  onRetry?: () => void;
  lang: "el" | "en";
  onRemoveApproval: (id: string) => void;
  onRequestConfirm: (confirm: PendingAdminConfirm) => void;
  onToast: (toast: ToastData | null) => void;
  onReloadOverview: () => void;
}

export default function ApprovalsTab({
  approvals,
  approvalsConfigured,
  approvalsMaintenance = false,
  retrying = false,
  onRetry,
  lang,
  onRemoveApproval,
  onRequestConfirm,
  onToast,
  onReloadOverview,
}: ApprovalsTabProps) {
  const { t } = useTranslation();
  const [decidingApprovalId, setDecidingApprovalId] = useState<string | null>(null);

  const handleApprovalDecision = useCallback(
    async (
      item: AdminApprovalItem,
      decision: "approve" | "reject",
      note = "",
      onError?: (message: string) => void,
    ): Promise<boolean> => {
      const notes = note.trim() || undefined;
      setDecidingApprovalId(item.id);
      onToast(null);
      try {
        if (decision === "approve") {
          await api.approvePulsarrRequest(item.id, notes);
        } else {
          await api.rejectPulsarrRequest(item.id, notes);
        }
        onRemoveApproval(item.id);
        onToast({
          id: `appr-${Date.now()}-${item.id}`,
          type: "success",
          title:
            decision === "approve"
              ? t("admin.ops.approvedToast")
              : t("admin.ops.rejectedToast"),
          message: item.title,
        });
        onReloadOverview();
        return true;
      } catch (err) {
        const resolved = resolveAdminError(err, t, t("admin.ops.approvalFailed"));
        if (onError) {
          onError(resolved.message);
        } else {
          onToast({
            id: `appr-err-${Date.now()}-${item.id}`,
            type: "error",
            title: t("common.error"),
            message: resolved.message,
            diagnostic: resolved.diagnostic,
          });
        }
        return false;
      } finally {
        setDecidingApprovalId(null);
      }
    },
    [t, onRemoveApproval, onToast, onReloadOverview],
  );

  const handleApproveItem = useCallback(
    (item: AdminApprovalItem, note: string) => {
      void handleApprovalDecision(item, "approve", note);
    },
    [handleApprovalDecision],
  );

  const handleRequestRejectApproval = useCallback(
    (item: AdminApprovalItem, note: string) => {
      onRequestConfirm({
        kind: "reject_approval",
        item,
        note,
        onConfirm: (onError) => handleApprovalDecision(item, "reject", note, onError),
      });
    },
    [handleApprovalDecision, onRequestConfirm],
  );

  return (
    <div className="space-y-3">
      {!approvalsConfigured ? (
        <EmptyState
          framed
          tone="amber"
          icon={<AlertIcon className="h-7 w-7" />}
          title={t("admin.ops.pulsarrNotConfigured")}
          blurb={t("admin.ops.pulsarrNotConfiguredBlurb")}
        />
      ) : approvalsMaintenance ? (
        <ServiceStatusNotice
          kind="maintenance"
          variant="empty"
          framed
          title={t("admin.ops.approvalsMaintenanceTitle")}
          message={t("admin.ops.approvalsMaintenanceBlurb")}
          onRetry={onRetry}
          retrying={retrying}
        />
      ) : approvals.length === 0 ? (
        <EmptyState
          framed
          icon={<CheckIcon className="h-7 w-7" />}
          title={t("admin.ops.noApprovals")}
          blurb={t("admin.ops.noApprovalsBlurb")}
        />
      ) : (
        approvals.map((item) => (
          <ApprovalCard
            key={item.id}
            item={item}
            lang={lang}
            busy={decidingApprovalId === item.id}
            onApprove={handleApproveItem}
            onRequestReject={handleRequestRejectApproval}
          />
        ))
      )}
    </div>
  );
}

const ApprovalCard = memo(function ApprovalCard({
  item,
  lang,
  busy,
  onApprove,
  onRequestReject,
}: {
  item: AdminApprovalItem;
  lang: "el" | "en";
  busy: boolean;
  onApprove: (item: AdminApprovalItem, note: string) => void;
  onRequestReject: (item: AdminApprovalItem, note: string) => void;
}) {
  const { t } = useTranslation();
  const [note, setNote] = useState("");
  const requester = item.username || item.requester || item.user_id || "—";

  return (
    <article className="rounded-card bg-surface p-4 sm:p-5">
      <div className="flex gap-3.5">
        <Poster
          src={item.thumb}
          alt={item.title}
          className="h-20 w-14 rounded-lg"
        />
        <div className="min-w-0 flex-1">
          <h2 className="text-body font-semibold text-label">{item.title}</h2>
          <p className="mt-0.5 text-subhead text-label-2">
            {requester} ·{" "}
            {item.media_type === "movie" ? t("subtitles.movie") : t("subtitles.show")}
          </p>
          {item.created_at && (
            <p className="mt-0.5 text-footnote text-label-3">
              {formatDateTime(item.created_at, lang)}
            </p>
          )}
          {item.reason && (
            <p className="mt-2 rounded-[10px] bg-warning/[0.1] px-2.5 py-1.5 text-footnote text-label-2">
              {item.reason}
            </p>
          )}
        </div>
      </div>

      <div className="mt-3 space-y-2.5 border-t border-sep pt-3">
        <input
          type="text"
          maxLength={500}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={t("admin.ops.approvalNotesPlaceholder")}
          aria-label={t("admin.ops.approvalNotesPlaceholder")}
          className="field"
        />
        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => onApprove(item, note)}
            aria-label={`${t("admin.ops.approve")} — ${item.title}`}
            className="btn btn-sm btn-filled gap-1.5"
          >
            {busy ? <Spinner className="h-4 w-4" /> : <CheckIcon className="h-4 w-4" />}
            <span>{t("admin.ops.approve")}</span>
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => onRequestReject(item, note)}
            aria-label={`${t("admin.ops.reject")} — ${item.title}`}
            className="btn btn-sm btn-destructive gap-1.5"
          >
            <XIcon className="h-4 w-4" />
            <span>{t("admin.ops.reject")}</span>
          </button>
        </div>
      </div>
    </article>
  );
});
