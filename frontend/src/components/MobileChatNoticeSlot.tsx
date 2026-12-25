import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { PlaybackCheckupIssue, UserEscalation } from "../api";
import {
  buildCheckupTranslationParams,
  OwnerReplyNoticeCard,
  PlaybackCheckupNoticeCard,
} from "./ChatNoticeCards";
import { ChevronRight } from "./Icons";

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
  const [expanded, setExpanded] = useState(initialExpanded);
  const [measuredOverflow, setMeasuredOverflow] = useState<boolean | null>(null);
  const [announcement, setAnnouncement] = useState("");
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

  const checkupParams = checkup ? buildCheckupTranslationParams(checkup) : null;
  const checkupTitle = checkup && checkupParams ? t(`home.checkup.${checkup.kind}Title`, checkupParams) : "";
  const checkupBlurb = checkup && checkupParams ? t(`home.checkup.${checkup.kind}Blurb`, checkupParams) : "";

  const activeText =
    active === "ownerReply" && ownerReply ? (ownerReply.admin_reply ?? "") : checkupBlurb;

  const likelyClipped =
    active === "ownerReply" && ownerReply
      ? exceedsTextThreshold(activeText, OWNER_REPLY_CHAR_THRESHOLD, OWNER_REPLY_LINE_THRESHOLD)
      : checkup
        ? exceedsTextThreshold(activeText, CHECKUP_BLURB_CHAR_THRESHOLD, CHECKUP_BLURB_LINE_THRESHOLD)
        : false;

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
          <OwnerReplyNoticeCard
            ownerReply={ownerReply}
            ownerName={ownerName}
            onDismiss={onDismissReply}
            variant="mobile"
            bodyId={bodyId}
            bodyRef={bodyRef}
            expanded={expanded}
            showExpandToggle={showExpandToggle}
            onToggleExpand={() => setExpanded((prev) => !prev)}
          />
        ) : checkup ? (
          <PlaybackCheckupNoticeCard
            checkup={checkup}
            onDismiss={onDismissCheckup}
            variant="mobile"
            blurb={checkupBlurb}
            bodyId={bodyId}
            bodyRef={bodyRef}
            expanded={expanded}
            showExpandToggle={showExpandToggle}
            onToggleExpand={() => setExpanded((prev) => !prev)}
          />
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
            className="row-press flex min-h-[44px] w-full items-center justify-between gap-2 px-3.5 py-2 text-left focus-visible:outline-offset-[-2px]"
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
