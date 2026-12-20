import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";

import type { PlaybackCheckupIssue, UserEscalation } from "../api";
import { ChevronDown, ChevronRight, LightbulbIcon, SparklesIcon, XIcon } from "./Icons";

const OWNER_REPLY_CHAR_THRESHOLD = 110;
const OWNER_REPLY_LINE_THRESHOLD = 3;
const CHECKUP_BLURB_CHAR_THRESHOLD = 95;
const CHECKUP_BLURB_LINE_THRESHOLD = 2;

function exceedsTextThreshold(text: string, charThreshold: number, lineThreshold: number): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.length > charThreshold) return true;
  return trimmed.split(/\r?\n/).length >= lineThreshold;
}

/**
 * Compact prioritized mobile notice slot for the Assistant landing page (< sm).
 * Shows one notice at a time below StatusCard, prioritizing ownerReply ahead of
 * the playback checkup tip, with a 44px switcher row to toggle between them.
 * Dismissing the active notice immediately promotes the remaining notice.
 */
export function MobileChatNoticeSlot({
  ownerReply,
  checkup,
  ownerName,
  onDismissReply,
  onDismissCheckup,
  initialNotice = "ownerReply",
  initialExpanded = false,
}: {
  ownerReply: UserEscalation | null;
  checkup: PlaybackCheckupIssue | null;
  ownerName: string;
  onDismissReply: () => void;
  onDismissCheckup: () => void;
  initialNotice?: "ownerReply" | "checkup";
  initialExpanded?: boolean;
}) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<"ownerReply" | "checkup">(initialNotice);
  const [announcement, setAnnouncement] = useState("");
  const [expanded, setExpanded] = useState(initialExpanded);
  const [measuredOverflow, setMeasuredOverflow] = useState<boolean | null>(null);
  const panelId = useId();
  const bodyId = useId();
  const bodyRef = useRef<HTMLParagraphElement | null>(null);

  const active: "ownerReply" | "checkup" | null =
    !ownerReply && !checkup
      ? null
      : selected === "ownerReply"
        ? ownerReply
          ? "ownerReply"
          : "checkup"
        : checkup
          ? "checkup"
          : "ownerReply";
  const prevActiveRef = useRef<"ownerReply" | "checkup" | null>(active);

  const checkupIdentity = checkup
    ? `${checkup.kind}:${checkup.device}:${checkup.guide_id}:${checkup.count}:${checkup.from_res ?? ""}:${checkup.to_res ?? ""}:${checkup.codec ?? ""}`
    : "";
  const noticeKey = `${active ?? ""}|${ownerReply?.id ?? ""}|${checkupIdentity}`;
  const prevNoticeKeyRef = useRef(noticeKey);

  useEffect(() => {
    if (prevNoticeKeyRef.current !== noticeKey) {
      prevNoticeKeyRef.current = noticeKey;
      setExpanded(false);
      setMeasuredOverflow(null);
    }
  }, [noticeKey]);

  const checkupParams = checkup
    ? {
        device: checkup.device,
        count: checkup.count,
        from_res: checkup.from_res ?? "",
        to_res: checkup.to_res ?? "",
        codec: checkup.codec ?? "DTS",
      }
    : null;
  const checkupTitle = checkup && checkupParams ? t(`home.checkup.${checkup.kind}Title`, checkupParams) : "";
  const checkupBlurb = checkup && checkupParams ? t(`home.checkup.${checkup.kind}Blurb`, checkupParams) : "";

  useEffect(() => {
    if (active === null) {
      setAnnouncement("");
      prevActiveRef.current = null;
      return;
    }

    if (prevActiveRef.current !== null && prevActiveRef.current !== active) {
      if (active === "ownerReply" && ownerReply) {
        const title = t("home.ownerReplyTitle", { owner: ownerName });
        const summary = [ownerReply.summary, ownerReply.admin_reply].filter(Boolean).join(" — ");
        setAnnouncement(t("home.mobileNotice.switchedAnnouncement", { title, summary }));
      } else if (active === "checkup" && checkup) {
        setAnnouncement(
          t("home.mobileNotice.switchedAnnouncement", {
            title: checkupTitle,
            summary: checkupBlurb,
          }),
        );
      }
    }

    prevActiveRef.current = active;
  }, [active, checkup, checkupBlurb, checkupTitle, ownerName, ownerReply, t]);

  const activeText =
    active === "ownerReply" && ownerReply ? (ownerReply.admin_reply ?? "") : checkupBlurb;

  const likelyClipped =
    active === "ownerReply" && ownerReply
      ? exceedsTextThreshold(activeText, OWNER_REPLY_CHAR_THRESHOLD, OWNER_REPLY_LINE_THRESHOLD)
      : checkup
        ? exceedsTextThreshold(activeText, CHECKUP_BLURB_CHAR_THRESHOLD, CHECKUP_BLURB_LINE_THRESHOLD)
        : false;

  useEffect(() => {
    if (expanded) return;
    const el = bodyRef.current;
    if (!el) return;

    const measure = () => {
      setMeasuredOverflow(el.scrollHeight > el.clientHeight + 1);
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded, noticeKey, activeText]);

  if (!ownerReply && !checkup) return null;

  const hasBoth = Boolean(ownerReply && checkup);
  const showExpandToggle = expanded || (measuredOverflow ?? likelyClipped);
  const nextNoticeLabel = hasBoth
    ? t("home.mobileNotice.nextNotice", {
        title:
          active === "ownerReply"
            ? t("home.checkup.badge")
            : t("home.ownerReplyTitle", { owner: ownerName }),
      })
    : "";

  return (
    <section
      aria-label={t("home.mobileNotice.regionLabel")}
      className="overflow-hidden rounded-card bg-surface sm:hidden"
    >
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </div>

      <div id={panelId} className="p-3.5">
        {active === "ownerReply" && ownerReply ? (
          <div className="flex items-start justify-between gap-2.5">
            <div className="flex min-w-0 items-start gap-2.5">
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
                  className={`mt-1 whitespace-pre-line break-words text-footnote leading-[1.4] text-label-2${
                    expanded ? "" : " line-clamp-3"
                  }`}
                >
                  {ownerReply.admin_reply}
                </p>
                {showExpandToggle && (
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-controls={bodyId}
                    onClick={() => setExpanded((prev) => !prev)}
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
              onClick={onDismissReply}
              aria-label={t("home.dismiss")}
              className="-mr-2 -mt-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 transition-[transform,background-color,color] hover:bg-fill-2 hover:text-label active:scale-90"
            >
              <XIcon className="h-4 w-4" />
            </button>
          </div>
        ) : checkup ? (
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-warning/[0.15] text-warning">
                  <LightbulbIcon className="h-[18px] w-[18px]" />
                </span>
                <span className="tag tag-amber">{t("home.checkup.badge")}</span>
              </div>
              <button
                type="button"
                onClick={onDismissCheckup}
                aria-label={t("home.dismiss")}
                className="-mr-2 -mt-1 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 transition-[transform,background-color,color] hover:bg-fill-2 hover:text-label active:scale-90"
              >
                <XIcon className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-2 min-w-0">
              <p className="text-subhead font-semibold leading-snug text-label">
                {checkupTitle}
              </p>
              <p
                id={bodyId}
                ref={bodyRef}
                className={`mt-1 text-footnote leading-[1.4] text-label-2${
                  expanded ? "" : " line-clamp-2"
                }`}
              >
                {checkupBlurb}
              </p>
              {showExpandToggle && (
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={bodyId}
                  onClick={() => setExpanded((prev) => !prev)}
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
              <Link
                to={`/guides/${checkup.guide_id}`}
                className={`btn btn-tinted flex min-h-[44px] w-full items-center justify-center gap-1 px-4 py-2 text-footnote ${
                  showExpandToggle ? "mt-1" : "mt-2.5"
                }`}
              >
                <span className="min-w-0">{t("home.checkup.openGuide")}</span>
                <ChevronRight className="h-3.5 w-3.5 shrink-0" />
              </Link>
            </div>
          </div>
        ) : null}
      </div>

      {hasBoth && (
        <div className="border-t border-sep">
          <button
            type="button"
            aria-controls={panelId}
            aria-label={t("home.mobileNotice.switchNoticeAria", { label: nextNoticeLabel })}
            onClick={() => {
              setSelected(active === "ownerReply" ? "checkup" : "ownerReply");
              setExpanded(false);
              setMeasuredOverflow(null);
            }}
            className="flex min-h-[44px] w-full items-center justify-between gap-2 px-3.5 py-2 text-left transition-colors hover:bg-fill focus-visible:outline-offset-[-2px]"
          >
            <span className="flex min-w-0 flex-1 items-start gap-2">
              <span
                aria-hidden="true"
                className={`mt-[0.45em] h-1.5 w-1.5 shrink-0 rounded-full ${
                  active === "ownerReply" ? "bg-warning" : "bg-accent"
                }`}
              />
              <span className="min-w-0 whitespace-normal break-words text-caption font-medium leading-snug text-label-2">
                {nextNoticeLabel}
              </span>
            </span>
            <ChevronRight className="h-4 w-4 shrink-0 text-label-3" />
          </button>
        </div>
      )}
    </section>
  );
}
