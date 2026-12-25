import type { Ref } from "react";
import { useTranslation } from "react-i18next";

import type { PlaybackCheckupIssue, UserEscalation } from "../api";
import { ChatLink } from "./ChatNavigationContext";
import { ChevronDown, ChevronRight, LightbulbIcon, SparklesIcon, XIcon } from "./Icons";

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
  variant: "mobile" | "desktop";
  bodyId?: string;
  bodyRef?: Ref<HTMLParagraphElement>;
  expanded?: boolean;
  showExpandToggle?: boolean;
  onToggleExpand?: () => void;
}

export function OwnerReplyNoticeCard({
  ownerReply,
  ownerName,
  onDismiss,
  variant,
  bodyId,
  bodyRef,
  expanded = false,
  showExpandToggle = false,
  onToggleExpand,
}: OwnerReplyNoticeCardProps) {
  const { t } = useTranslation();
  const isDesktop = variant === "desktop";

  const content = (
    <div className={`flex items-start justify-between ${isDesktop ? "gap-3" : "gap-2.5"}`}>
      <div className={`flex min-w-0 items-start ${isDesktop ? "gap-3" : "gap-2.5"}`}>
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
          <p
            id={bodyId}
            ref={bodyRef}
            className={
              isDesktop
                ? "mt-1.5 whitespace-pre-line break-words text-subhead text-label-2"
                : `mt-1 whitespace-pre-line break-words text-footnote leading-[1.4] text-label-2${
                    expanded ? "" : " line-clamp-3"
                  }`
            }
          >
            {ownerReply.admin_reply}
          </p>
          {!isDesktop && showExpandToggle && onToggleExpand && (
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={bodyId}
              onClick={onToggleExpand}
              className="-mb-1.5 -ml-2 mt-0.5 inline-flex min-h-[44px] items-center gap-1 rounded-lg px-2 text-footnote font-medium text-accent-text transition-colors hover:bg-fill active:opacity-80"
            >
              <span>
                {expanded
                  ? t("home.mobileNotice.showLess")
                  : t("home.mobileNotice.showMore")}
              </span>
              <ChevronDown
                className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${
                  expanded ? "rotate-180" : ""
                }`}
              />
            </button>
          )}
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

  if (isDesktop) {
    return <div className="rounded-card bg-surface p-3.5 sm:p-4">{content}</div>;
  }
  return content;
}

export interface PlaybackCheckupNoticeCardProps {
  checkup: PlaybackCheckupIssue;
  onDismiss: () => void;
  variant: "mobile" | "desktop";
  blurb?: string;
  bodyId?: string;
  bodyRef?: Ref<HTMLParagraphElement>;
  expanded?: boolean;
  showExpandToggle?: boolean;
  onToggleExpand?: () => void;
}

export function PlaybackCheckupNoticeCard({
  checkup,
  onDismiss,
  variant,
  blurb,
  bodyId,
  bodyRef,
  expanded = false,
  showExpandToggle = false,
  onToggleExpand,
}: PlaybackCheckupNoticeCardProps) {
  const { t } = useTranslation();
  const isDesktop = variant === "desktop";
  const translationParams = buildCheckupTranslationParams(checkup);
  const resolvedBlurb = blurb ?? t(`home.checkup.${checkup.kind}Blurb`, translationParams);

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
      <div className={isDesktop ? "mt-2 min-w-0 sm:mt-2.5" : "mt-2 min-w-0"}>
        <p className="text-subhead font-semibold leading-snug text-label">
          {t(`home.checkup.${checkup.kind}Title`, translationParams)}
        </p>
        <p
          id={bodyId}
          ref={bodyRef}
          className={
            isDesktop
              ? "mt-1 text-footnote leading-[1.4] text-label-2"
              : `mt-1 text-footnote leading-[1.4] text-label-2${
                  expanded ? "" : " line-clamp-2"
                }`
          }
        >
          {resolvedBlurb}
        </p>
        {!isDesktop && showExpandToggle && onToggleExpand && (
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={onToggleExpand}
            className="-ml-2 mt-0.5 inline-flex min-h-[44px] items-center gap-1 rounded-lg px-2 text-footnote font-medium text-accent-text transition-colors hover:bg-fill active:opacity-80"
          >
            <span>
              {expanded
                ? t("home.mobileNotice.showLess")
                : t("home.mobileNotice.showMore")}
            </span>
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 transition-transform duration-200 ${
                expanded ? "rotate-180" : ""
              }`}
            />
          </button>
        )}
        <ChatLink
          to={`/guides/${checkup.guide_id}`}
          className={
            isDesktop
              ? "btn btn-tinted mt-2.5 flex min-h-[44px] w-full items-center justify-center gap-1 px-4 py-2 text-footnote sm:mt-3 sm:inline-flex sm:w-auto sm:text-subhead"
              : `btn btn-tinted flex min-h-[44px] w-full items-center justify-center gap-1 px-4 py-2 text-footnote ${
                  showExpandToggle ? "mt-1" : "mt-2.5"
                }`
          }
        >
          <span className="min-w-0">{t("home.checkup.openGuide")}</span>
          <ChevronRight className="h-3.5 w-3.5 shrink-0" />
        </ChatLink>
      </div>
    </>
  );

  if (isDesktop) {
    return <div className="rounded-card bg-surface p-3.5 sm:p-4">{content}</div>;
  }
  return <div>{content}</div>;
}
