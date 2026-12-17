import { memo, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { ComposeIcon, TrashIcon } from "./Icons";
import { Sheet } from "./Sheet";
import { SwipeRow } from "./SwipeRow";

export interface ChatHistoryItem {
  id: number;
  title: string;
  updated_at: string;
}

const SHEET_EXIT_MS = 300;

function formatWhen(iso: string, lang: "el" | "en"): string {
  return new Date(iso).toLocaleDateString(lang === "el" ? "el-GR" : "en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export const ChatHistorySheet = memo(function ChatHistorySheet({
  open,
  onClose,
  history,
  conversationId,
  lang,
  onNewChat,
  onOpenConversation,
  onRemoveConversation,
}: {
  open: boolean;
  onClose: () => void;
  history: ChatHistoryItem[];
  conversationId: number | null;
  lang: "el" | "en";
  onNewChat: () => void;
  onOpenConversation: (id: number) => void;
  onRemoveConversation: (id: number) => void;
}) {
  const { t } = useTranslation();
  // Keep children mounted only while open or during Sheet's 300 ms exit
  // animation so closed sheets never run history.map or formatWhen.
  const [keepContent, setKeepContent] = useState(open);

  useEffect(() => {
    if (open) {
      setKeepContent(true);
      return;
    }
    if (!keepContent) return;
    const timer = window.setTimeout(() => setKeepContent(false), SHEET_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open, keepContent]);

  const showContent = open || keepContent;

  return (
    <Sheet open={open} onClose={onClose} title={t("chat.history")}>
      {showContent ? (
        <>
          <div className="group-list">
            <button
              type="button"
              onClick={() => {
                onClose();
                onNewChat();
              }}
              className="row row-press text-accent-text"
            >
              <ComposeIcon className="h-[22px] w-[22px] shrink-0" />
              <span className="text-body font-medium">{t("chat.newChat")}</span>
            </button>
          </div>

          {history.length === 0 ? (
            <p className="px-4 py-10 text-center text-subhead text-label-2">
              {t("chat.historyEmptySheet", {
                defaultValue:
                  lang === "el"
                    ? "Δεν υπάρχουν προηγούμενες συνομιλίες"
                    : "No previous conversations",
              })}
            </p>
          ) : (
            <div className="group-list mt-5">
              {history.map((conversation) => {
                const current = conversationId === conversation.id;
                return (
                  <SwipeRow
                    key={conversation.id}
                    actionLabel={t("chat.delete", {
                      defaultValue: lang === "el" ? "Διαγραφή" : "Delete",
                    })}
                    onAction={() => onRemoveConversation(conversation.id)}
                    contentClassName="flex items-center bg-surface-solid-2"
                  >
                    <button
                      type="button"
                      aria-current={current ? "true" : undefined}
                      onClick={() => {
                        onClose();
                        onOpenConversation(conversation.id);
                      }}
                      className="row row-press min-w-0 flex-1 pr-1"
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
                    {/* Always visible so keyboard and screen reader users on touch devices can delete rows without swiping. */}
                    <button
                      type="button"
                      onClick={() => onRemoveConversation(conversation.id)}
                      className="flex h-12 w-12 shrink-0 items-center justify-center text-label-3 transition-colors hover:text-danger"
                      aria-label={`${t("chat.delete", { defaultValue: lang === "el" ? "Διαγραφή" : "Delete" })} ${conversation.title}`}
                    >
                      <TrashIcon className="h-[18px] w-[18px]" />
                    </button>
                  </SwipeRow>
                );
              })}
            </div>
          )}
          {history.length > 0 && (
            <p className="group-footer [@media(hover:hover)]:hidden">
              {t("chat.historySwipeHint", {
                defaultValue:
                  lang === "el"
                    ? "Πάτησε το κουμπί διαγραφής ή σύρε αριστερά για εμφάνιση της Διαγραφής. Μπορείς να αναιρέσεις μέσα σε 5 δευτερόλεπτα."
                    : "Tap the delete button or swipe left to reveal Delete. You can undo within 5 seconds.",
              })}
            </p>
          )}
        </>
      ) : null}
    </Sheet>
  );
});
