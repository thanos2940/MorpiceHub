import { forwardRef, memo } from "react";
import { useTranslation } from "react-i18next";

import { UNDO_DELETE_DURATION_SECONDS } from "../utils/undo";

import { ComposeIcon, TrashIcon } from "./Icons";
import { InlineErrorBanner } from "./InlineErrorBanner";
import { Drawer, type DrawerHandle } from "./Drawer";

const NOOP = () => {};

export interface ChatHistoryItem {
  id: number;
  title: string;
  updated_at: string;
}

function formatWhen(iso: string, lang: "el" | "en"): string {
  return new Date(iso).toLocaleDateString(lang === "el" ? "el-GR" : "en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export interface ChatHistoryContentProps {
  onClose: () => void;
  history: ChatHistoryItem[];
  loading?: boolean;
  error?: boolean;
  offline?: boolean;
  onRetry?: () => void;
  conversationId: number | null;
  lang: "el" | "en";
  onNewChat: () => void;
  onOpenConversation: (id: number) => void;
  onRemoveConversation: (id: number) => void;
}

/**
 * Chat history on phones and tablets: a drawer from the left. It opens from
 * the History button by the composer, or by swiping right on the chat, and
 * swiping it left puts it away (see the gesture design). Rows keep a visible
 * delete button rather than swipe-to-delete, so a swipe left on the list
 * always means "close".
 */
export const ChatHistorySheet = memo(
  forwardRef<
    DrawerHandle,
    ChatHistoryContentProps & {
      open: boolean;
      /** Mounted closed while a swipe on the chat decides whether to open it. */
      peeking?: boolean;
    }
  >(function ChatHistorySheet(
    {
      open,
      peeking = false,
      onClose,
      history,
      loading = false,
      error = false,
      offline = false,
      onRetry = NOOP,
      conversationId,
      lang,
      onNewChat,
      onOpenConversation,
      onRemoveConversation,
    },
    ref,
  ) {
    const { t } = useTranslation();

    return (
      <Drawer
        ref={ref}
        open={open}
        peeking={peeking}
        onClose={onClose}
        title={t("chat.history")}
        footer={
          <p className="pb-1 text-center text-footnote text-label-3 [@media(hover:hover)]:hidden">
            {t("chat.historySwipeClose")}
          </p>
        }
      >
        <ChatHistoryContent
          onClose={onClose}
          history={history}
          loading={loading}
          error={error}
          offline={offline}
          onRetry={onRetry}
          conversationId={conversationId}
          lang={lang}
          onNewChat={onNewChat}
          onOpenConversation={onOpenConversation}
          onRemoveConversation={onRemoveConversation}
        />
      </Drawer>
    );
  }),
);

/**
 * Inner body of the mobile Chat History drawer: New chat button, error/retry
 * banner, loading skeleton, conversation list with visible delete buttons, and
 * undo-delete hint. Lazy-loaded inside the eager `Drawer` shell in `Chat.tsx`.
 */
export const ChatHistoryContent = memo(function ChatHistoryContent({
  onClose,
  history,
  loading = false,
  error = false,
  offline = false,
  onRetry = NOOP,
  conversationId,
  lang,
  onNewChat,
  onOpenConversation,
  onRemoveConversation,
}: ChatHistoryContentProps) {
  const { t } = useTranslation();

  return (
    <>
      <button
        type="button"
        onClick={() => {
          onClose();
          onNewChat();
        }}
        className="btn btn-filled flex h-12 w-full items-center justify-center gap-2 text-body font-semibold"
      >
        <ComposeIcon className="h-5 w-5 shrink-0" />
        <span>{t("chat.newChat")}</span>
      </button>

      {error && (
        <InlineErrorBanner
          message={t("chat.historyLoadFailed")}
          onRetry={onRetry}
          retrying={loading}
          className="mt-4"
        />
      )}

      {loading && history.length === 0 ? (
        <div role="status" aria-label={t("common.loading")} className="mt-4 space-y-0.5">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="flex min-h-[52px] items-center rounded-[14px] px-3 py-2">
              <div className="min-w-0 flex-1 space-y-2">
                <div className={`skeleton h-4 ${i % 2 === 0 ? "w-2/3" : "w-1/2"}`} />
                <div className="skeleton h-3 w-1/3" />
              </div>
            </div>
          ))}
        </div>
      ) : !loading && !error && history.length === 0 ? (
        <p className="px-4 py-10 text-center text-subhead text-label-2">
          {t("chat.historyEmptySheet", {
            defaultValue:
              lang === "el" ? "Δεν υπάρχουν προηγούμενες συνομιλίες" : "No previous conversations",
          })}
        </p>
      ) : history.length > 0 ? (
        <ul className="mt-4 space-y-0.5">
          {history.map((conversation) => {
            const current = conversationId === conversation.id;
            return (
              <li
                key={conversation.id}
                className={`flex items-center rounded-[14px] ${current ? "bg-fill-2" : ""}`}
              >
                <button
                  type="button"
                  aria-current={current ? "true" : undefined}
                  onClick={() => {
                    onClose();
                    onOpenConversation(conversation.id);
                  }}
                  className="flex min-h-[52px] min-w-0 flex-1 items-center rounded-[14px] px-3 py-2 text-left transition-colors active:bg-fill"
                >
                  <span className="min-w-0 flex-1">
                    <span
                      className={`block truncate text-body ${current ? "font-semibold text-accent-text" : "text-label"}`}
                    >
                      {conversation.title}
                    </span>
                    <span className="block text-footnote text-label-2">
                      {formatWhen(conversation.updated_at, lang)}
                    </span>
                  </span>
                </button>
                {/* Always visible: the only way to delete here, for touch, keyboard and screen readers alike. */}
                <button
                  type="button"
                  disabled={offline}
                  onClick={() => onRemoveConversation(conversation.id)}
                  className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[14px] text-label-3 transition-colors hover:text-danger active:bg-danger/[0.14] active:text-danger-text disabled:pointer-events-none disabled:opacity-35"
                  aria-label={
                    offline
                      ? t("chat.deleteOffline", { title: conversation.title })
                      : `${t("chat.delete", { defaultValue: lang === "el" ? "Διαγραφή" : "Delete" })} ${conversation.title}`
                  }
                >
                  <TrashIcon className="h-[18px] w-[18px]" />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {history.length > 0 && (
        <p className="mt-3 px-3 text-footnote text-label-3">
          {t("chat.historyDeleteHint", {
            seconds: UNDO_DELETE_DURATION_SECONDS,
            defaultValue:
              lang === "el"
                ? `Τη διέγραψες κατά λάθος; Μπορείς να την επαναφέρεις μέσα σε ${UNDO_DELETE_DURATION_SECONDS} δευτερόλεπτα.`
                : `Deleted one by mistake? You can undo within ${UNDO_DELETE_DURATION_SECONDS} seconds.`,
          })}
        </p>
      )}
    </>
  );
});
