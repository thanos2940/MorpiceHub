import { useTranslation } from "react-i18next";

import type { PlaybackCheckupIssue, UserEscalation } from "../api";
import { ChatLink } from "./ChatNavigationContext";
import { ChevronRight, LightbulbIcon, SparklesIcon, XIcon } from "./Icons";

export function buildCheckupTranslationParams(checkup: PlaybackCheckupIssue) {
  return {
    device: checkup.device,
    count: checkup.count,
    from_res: checkup.from_res ?? "",
    to_res: checkup.to_res ?? "",
    codec: checkup.codec ?? "DTS",
  };
}

export interface OwnerReplyNoticeCardProps {
  ownerReply: UserEscalation;
  ownerName: string;
  onDismiss: () => void;
}

export function OwnerReplyNoticeCard({
  ownerReply,
  ownerName,
  onDismiss,
}: OwnerReplyNoticeCardProps) {
  const { t } = useTranslation();

  const content = (
    <div className="flex items-start justify-between gap-3">
      <div className="flex min-w-0 items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent/[0.15] text-accent-text">
          <SparklesIcon className="h-[18px] w-[18px]" />
        </span>
        <div className="min-w-0">
          <p className="text-subhead font-semibold text-label">
            {t("home.ownerReplyTitle", { owner: ownerName })}
          </p>
          {ownerReply.summary && (
            <p className="mt-0.5 line-clamp-1 text-footnote text-label-3">
              {ownerReply.summary}
            </p>
          )}
          <p className="mt-1.5 whitespace-pre-line break-words text-subhead text-label-2">
            {ownerReply.admin_reply}
          </p>
        </div>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t("home.dismiss")}
        className="-mr-2 -mt-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 transition-[transform,background-color,color] hover:bg-fill-2 hover:text-label active:scale-90"
      >
        <XIcon className="h-4 w-4" />
      </button>
    </div>
  );

  return <div className="rounded-card bg-surface p-3.5 sm:p-4">{content}</div>;
}

export interface PlaybackCheckupNoticeCardProps {
  checkup: PlaybackCheckupIssue;
  onDismiss: () => void;
}

export function PlaybackCheckupNoticeCard({
  checkup,
  onDismiss,
}: PlaybackCheckupNoticeCardProps) {
  const { t } = useTranslation();
  const translationParams = buildCheckupTranslationParams(checkup);

  const content = (
    <>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-warning/[0.15] text-warning">
            <LightbulbIcon className="h-[18px] w-[18px]" />
          </span>
          <span className="tag tag-amber">{t("home.checkup.badge")}</span>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label={t("home.dismiss")}
          className="-mr-2 -mt-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 transition-[transform,background-color,color] hover:bg-fill-2 hover:text-label active:scale-90"
        >
          <XIcon className="h-4 w-4" />
        </button>
      </div>
      <div className="mt-2 min-w-0 sm:mt-2.5">
        <p className="text-subhead font-semibold leading-snug text-label">
          {t(`home.checkup.${checkup.kind}Title`, translationParams)}
        </p>
        <p className="mt-1 text-footnote leading-[1.4] text-label-2">
          {t(`home.checkup.${checkup.kind}Blurb`, translationParams)}
        </p>
        <ChatLink
          to={`/guides/${checkup.guide_id}`}
          className="btn btn-tinted mt-2.5 flex min-h-[44px] w-full items-center justify-center gap-1 px-4 py-2 text-footnote sm:mt-3 sm:inline-flex sm:w-auto sm:text-subhead"
        >
          <span className="min-w-0">{t("home.checkup.openGuide")}</span>
          <ChevronRight className="h-3.5 w-3.5 shrink-0" />
        </ChatLink>
      </div>
    </>
  );

  return <div className="rounded-card bg-surface p-3.5 sm:p-4">{content}</div>;
}
