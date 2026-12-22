import { forwardRef, memo } from "react";
import { useTranslation } from "react-i18next";

import { AlertIcon, ComposeIcon, TrashIcon } from "./Icons";
import { Drawer, type DrawerHandle } from "./Drawer";
import { RowsSkeleton } from "./RowsSkeleton";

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
    {
      open: boolean;
      /** Mounted closed while a swipe on the chat decides whether to open it. */
      peeking?: boolean;
      onClose: () => void;
      history: ChatHistoryItem[];
      loading?: boolean;
      error?: boolean;
      onRetry?: () => void;
      conversationId: number | null;
      lang: "el" | "en";
      onNewChat: () => void;
      onOpenConversation: (id: number) => void;
      onRemoveConversation: (id: number) => void;
    }
  >(function ChatHistorySheet(
    {
      open,
      peeking = false,
      onClose,
      history,
      loading = false,
      error = false,
      onRetry,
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

        {history.length === 0 ? (
          loading ? (
            <div className="mt-4">
              <RowsSkeleton count={4} />
            </div>
          ) : error ? (
            <div
              role="alert"
              className="mt-4 flex flex-col gap-3.5 rounded-card border border-danger/25 bg-danger/[0.1] p-4"
            >
              <div className="flex items-start gap-2.5">
                <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-danger" />
                <div className="min-w-0 flex-1 space-y-1">
                  <h3 className="text-body font-semibold text-label">
                    {t("chat.historyLoadFailedTitle", {
                      defaultValue:
                        lang === "el"
                          ? "Δεν ήταν δυνατή η φόρτωση των συνομιλιών"
                          : "Couldn't load conversations",
                    })}
                  </h3>
                  <p className="text-footnote text-label-2">
                    {t("chat.historyLoadFailed", {
                      defaultValue:
                        lang === "el"
                          ? "Έλεγξε τη σύνδεσή σου και δοκίμασε ξανά."
                          : "Check your connection and try again.",
                    })}
                  </p>
                </div>
              </div>
              {onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="btn btn-filled h-11 w-full text-subhead font-semibold"
                >
                  {t("chat.retryHistory", {
                    defaultValue: lang === "el" ? "Δοκίμασε ξανά" : "Try again",
                  })}
                </button>
              )}
            </div>
          ) : (
            <p className="px-4 py-10 text-center text-subhead text-label-2">
              {t("chat.historyEmptySheet", {
                defaultValue:
                  lang === "el" ? "Δεν υπάρχουν προηγούμενες συνομιλίες" : "No previous conversations",
              })}
            </p>
          )
        ) : (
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
                    onClick={() => onRemoveConversation(conversation.id)}
                    className="flex h-12 w-12 shrink-0 items-center justify-center text-label-3 transition-colors hover:text-danger"
                    aria-label={`${t("chat.delete", { defaultValue: lang === "el" ? "Διαγραφή" : "Delete" })} ${conversation.title}`}
                  >
                    <TrashIcon className="h-[18px] w-[18px]" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {history.length > 0 && (
          <p className="mt-3 px-3 text-footnote text-label-3">{t("chat.historyDeleteHint")}</p>
        )}
      </Drawer>
    );
  }),
);
