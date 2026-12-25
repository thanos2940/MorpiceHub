import { memo, Suspense } from "react";
import { useTranslation } from "react-i18next";

import type { ChatWidget } from "../api";
import type { ResolvedEscalationState } from "../utils/chatWidgets";
import { ChunkErrorBoundary, retryableLazy as lazy } from "./ChunkErrorBoundary";

export type AdminSessionsData = Extract<ChatWidget, { kind: "admin_sessions" }>;
export type AdminHealthData = Extract<ChatWidget, { kind: "admin_health" }>;
export type AdminApprovalsData = Extract<ChatWidget, { kind: "admin_approvals" }>;
export type AdminEscalationsData = Extract<ChatWidget, { kind: "admin_escalations" }>;
export type AdminQuotasData = Extract<ChatWidget, { kind: "admin_quotas" }>;

export type AdminChatWidgetData =
  | AdminSessionsData
  | AdminHealthData
  | AdminApprovalsData
  | AdminEscalationsData
  | AdminQuotasData;

const AdminStatusWidget = lazy(() => import("./chat/AdminStatusWidgets"));
const AdminQueueWidget = lazy(() => import("./chat/AdminQueueWidgets"));
const AdminQuotasWidget = lazy(() => import("./chat/AdminQuotasWidget"));

export function preloadAdminWidgetKind(kind: AdminChatWidgetData["kind"]): Promise<void> {
  switch (kind) {
    case "admin_sessions":
    case "admin_health":
      return AdminStatusWidget.preload();
    case "admin_approvals":
    case "admin_escalations":
      return AdminQueueWidget.preload();
    case "admin_quotas":
      return AdminQuotasWidget.preload();
    default:
      return Promise.resolve();
  }
}

export function preloadAllAdminChatWidgets(): Promise<void> {
  return Promise.all([
    AdminStatusWidget.preload(),
    AdminQueueWidget.preload(),
    AdminQuotasWidget.preload(),
  ]).then(() => undefined);
}

function AdminGroupFallback() {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      aria-label={t("common.loading")}
      className="min-h-[128px] rounded-card bg-surface p-4 sm:p-5"
    >
      <div className="flex items-start gap-3">
        <div className="skeleton h-10 w-10 shrink-0 rounded-[11px]" />
        <div className="min-w-0 flex-1 space-y-2 pt-0.5">
          <div className="skeleton h-4 w-2/5" />
          <div className="skeleton h-3.5 w-3/5" />
        </div>
      </div>
      <div className="mt-4 space-y-2 rounded-[16px] bg-surface-2 p-3.5">
        <div className="skeleton h-3.5 w-3/4" />
        <div className="skeleton h-3 w-1/2" />
      </div>
    </div>
  );
}

export const AdminChatWidget = memo(function AdminChatWidget({
  widget,
  onActionPrompt,
  resolvedApprovalIds,
  resolvedEscalations,
  disabled = false,
}: {
  widget: AdminChatWidgetData;
  onActionPrompt?: (prompt: string) => void;
  resolvedApprovalIds?: ReadonlySet<string>;
  resolvedEscalations?: ReadonlyMap<string, ResolvedEscalationState>;
  disabled?: boolean;
}) {
  const { t } = useTranslation();

  switch (widget.kind) {
    case "admin_sessions":
    case "admin_health":
      return (
        <ChunkErrorBoundary
          variant="compact"
          resetKey={widget.kind}
          message={t("chat.errors.chunk_admin_widget_failed")}
          onRetry={AdminStatusWidget.reset}
        >
          <Suspense fallback={<AdminGroupFallback />}>
            <AdminStatusWidget
              widget={widget}
              onActionPrompt={onActionPrompt}
              disabled={disabled}
            />
          </Suspense>
        </ChunkErrorBoundary>
      );
    case "admin_approvals":
    case "admin_escalations":
      return (
        <ChunkErrorBoundary
          variant="compact"
          resetKey={widget.kind}
          message={t("chat.errors.chunk_admin_widget_failed")}
          onRetry={AdminQueueWidget.reset}
        >
          <Suspense fallback={<AdminGroupFallback />}>
            <AdminQueueWidget
              widget={widget}
              onActionPrompt={onActionPrompt}
              resolvedApprovalIds={resolvedApprovalIds}
              resolvedEscalations={resolvedEscalations}
              disabled={disabled}
            />
          </Suspense>
        </ChunkErrorBoundary>
      );
    case "admin_quotas":
      return (
        <ChunkErrorBoundary
          variant="compact"
          resetKey={widget.kind}
          message={t("chat.errors.chunk_admin_widget_failed")}
          onRetry={AdminQuotasWidget.reset}
        >
          <Suspense fallback={<AdminGroupFallback />}>
            <AdminQuotasWidget widget={widget} />
          </Suspense>
        </ChunkErrorBoundary>
      );
    default:
      return null;
  }
});

export default AdminChatWidget;
