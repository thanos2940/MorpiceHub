import { memo, Suspense } from "react";
import { useTranslation } from "react-i18next";

import type { ChatWidget } from "../api";
import type { ResolvedEscalationState } from "../utils/chatWidgets";
import { ChunkErrorBoundary, retryableLazy as lazy } from "./ChunkErrorBoundary";

const ChatQuotaWidget = lazy(() => import("./chat/ChatQuotaWidget"));
const ChatMediaStatusWidget = lazy(() => import("./chat/ChatMediaStatusWidgets"));
const ChatMediaDetailWidget = lazy(() => import("./chat/ChatMediaDetailWidgets"));
const ChatListWidget = lazy(() => import("./chat/ChatListWidgets"));
const AdminChatWidget = lazy(() =>
  import("./AdminChatWidgets").then((m) => ({ default: m.AdminChatWidget })),
);

export function preloadChatWidgetKind(kind: ChatWidget["kind"]): Promise<void> {
  switch (kind) {
    case "quota_watchlist":
      return Promise.all([
        ChatQuotaWidget.preload(),
        import("./chat/ChatQuotaWidget").then((m) => m.preloadQuotaMeterRow()).catch(() => undefined),
      ]).then(() => undefined);
    case "media_status":
    case "downloads":
      return ChatMediaStatusWidget.preload();
    case "subtitles_status":
    case "media_tracks":
      return ChatMediaDetailWidget.preload();
    case "playback":
    case "whats_new":
    case "playback_history":
      return ChatListWidget.preload();
    case "admin_sessions":
    case "admin_health":
    case "admin_approvals":
    case "admin_escalations":
    case "admin_quotas":
      return AdminChatWidget.preload();
    default:
      return Promise.resolve();
  }
}

export function preloadAllUserChatWidgets(): Promise<void> {
  return Promise.all([
    ChatQuotaWidget.preload(),
    import("./chat/ChatQuotaWidget").then((m) => m.preloadQuotaMeterRow()).catch(() => undefined),
    ChatMediaStatusWidget.preload(),
    ChatMediaDetailWidget.preload(),
    ChatListWidget.preload(),
  ]).then(() => undefined);
}

function WidgetFallback() {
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

function AdminWidgetFallback() {
  return <WidgetFallback />;
}

export const ChatWidgets = memo(function ChatWidgets({
  widgets,
  onActionPrompt,
  onEscalate,
  resolvedApprovalIds,
  resolvedEscalations,
  canRequest = false,
  disabled = false,
}: {
  widgets?: ChatWidget[];
  onActionPrompt?: (prompt: string) => void;
  onEscalate?: (summary: string) => void;
  resolvedApprovalIds?: ReadonlySet<string>;
  resolvedEscalations?: ReadonlyMap<string, ResolvedEscalationState>;
  canRequest?: boolean;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  if (!widgets || widgets.length === 0) return null;

  return (
    <div className="space-y-3 pt-1">
      {widgets.map((widget, idx) => {
        const key = `${widget.kind}-${"title" in widget ? widget.title : idx}-${idx}`;
        switch (widget.kind) {
          case "quota_watchlist":
            return (
              <ChunkErrorBoundary
                key={key}
                variant="compact"
                resetKey={key}
                message={t("chat.errors.chunk_widgets_failed")}
                onRetry={ChatQuotaWidget.reset}
              >
                <Suspense fallback={<WidgetFallback />}>
                  <ChatQuotaWidget
                    widget={widget}
                    onEscalate={onEscalate}
                    disabled={disabled}
                  />
                </Suspense>
              </ChunkErrorBoundary>
            );
          case "media_status":
          case "downloads":
            return (
              <ChunkErrorBoundary
                key={key}
                variant="compact"
                resetKey={key}
                message={t("chat.errors.chunk_widgets_failed")}
                onRetry={ChatMediaStatusWidget.reset}
              >
                <Suspense fallback={<WidgetFallback />}>
                  <ChatMediaStatusWidget
                    widget={widget}
                    onActionPrompt={onActionPrompt}
                    onEscalate={onEscalate}
                    canRequest={canRequest}
                    disabled={disabled}
                  />
                </Suspense>
              </ChunkErrorBoundary>
            );
          case "subtitles_status":
          case "media_tracks":
            return (
              <ChunkErrorBoundary
                key={key}
                variant="compact"
                resetKey={key}
                message={t("chat.errors.chunk_widgets_failed")}
                onRetry={ChatMediaDetailWidget.reset}
              >
                <Suspense fallback={<WidgetFallback />}>
                  <ChatMediaDetailWidget
                    widget={widget}
                    onActionPrompt={onActionPrompt}
                    disabled={disabled}
                  />
                </Suspense>
              </ChunkErrorBoundary>
            );
          case "playback":
          case "whats_new":
          case "playback_history":
            return (
              <ChunkErrorBoundary
                key={key}
                variant="compact"
                resetKey={key}
                message={t("chat.errors.chunk_widgets_failed")}
                onRetry={ChatListWidget.reset}
              >
                <Suspense fallback={<WidgetFallback />}>
                  <ChatListWidget
                    widget={widget}
                    onActionPrompt={onActionPrompt}
                    disabled={disabled}
                  />
                </Suspense>
              </ChunkErrorBoundary>
            );
          case "admin_sessions":
          case "admin_health":
          case "admin_approvals":
          case "admin_escalations":
          case "admin_quotas":
            return (
              <ChunkErrorBoundary
                key={key}
                variant="compact"
                resetKey={key}
                message={t("chat.errors.chunk_admin_widget_failed")}
                onRetry={AdminChatWidget.reset}
              >
                <Suspense fallback={<AdminWidgetFallback />}>
                  <AdminChatWidget
                    widget={widget}
                    onActionPrompt={onActionPrompt}
                    resolvedApprovalIds={resolvedApprovalIds}
                    resolvedEscalations={resolvedEscalations}
                    disabled={disabled}
                  />
                </Suspense>
              </ChunkErrorBoundary>
            );
          default:
            return null;
        }
      })}
    </div>
  );
});
