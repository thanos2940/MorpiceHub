import { useEffect, useRef, useState, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import type { DownloadItem, PlaybackCheckupIssue, PlaybackSession, UserEscalation } from "../api";
import { ChatLink } from "./ChatNavigationContext";
import { OwnerReplyNoticeCard, PlaybackCheckupNoticeCard } from "./ChatNoticeCards";
import { LazySheetSlot, retryableLazy } from "./ChunkErrorBoundary";
import {
  AlertIcon,
  ChevronRight,
  DownloadIcon,
  LightbulbIcon,
  PhoneIcon,
  ShieldIcon,
  SparklesIcon,
  WrenchIcon,
  XIcon,
} from "./Icons";

// Both sheets stay out of the landing chunk until someone opens them.
const Sheet = retryableLazy(() => import("./Sheet").then((m) => ({ default: m.Sheet })));
const PWAInstallModal = retryableLazy(() =>
  import("./PWAInstallModal").then((m) => ({ default: m.PWAInstallModal })),
);

export type ChatNoticeId =
  | "service"
  | "ownerReply"
  | "attention"
  | "playback"
  | "stuck"
  | "download"
  | "checkup"
  | "install";

/** Lower ranks first. Notices sharing a rank keep the order they are built in. */
export const CHAT_NOTICE_PRIORITY: Record<ChatNoticeId, number> = {
  // 1. An outage, or the owner answering a report.
  service: 1,
  ownerReply: 1,
  // 2. Something waiting on this person.
  attention: 2,
  playback: 2,
  stuck: 2,
  // 3. A download on its way.
  download: 3,
  // 4 and 5. Tips.
  checkup: 4,
  install: 5,
};

export interface ChatNotice {
  id: ChatNoticeId;
  title: string;
  /** Short trailing value, such as a percentage. */
  detail?: string;
  /** 0–100, drawn as a hairline along the bottom of the strip. */
  progress?: number;
}

export interface ChatNoticeData {
  streamMaintenance: boolean;
  ownerReply: UserEscalation | null;
  ownerName: string;
  /** Open reports and approvals waiting on an admin; 0 for everyone else. */
  attentionCount: number;
  session: PlaybackSession | null;
  downloads: DownloadItem[];
  checkup: PlaybackCheckupIssue | null;
  showInstall: boolean;
}

export function isImportingDownloadItem(item: Pick<DownloadItem, "state" | "stuck">): boolean {
  return (
    !item.stuck &&
    ["importing", "importpending"].includes(String(item.state || "").trim().toLowerCase())
  );
}

export function isIdleDownloadSpeedFallback(speed: string | number | null | undefined): boolean {
  if (speed == null) return true;
  if (typeof speed === "number") return !Number.isFinite(speed) || speed <= 0;
  const trimmed = speed.trim();
  if (!trimmed) return true;
  const match = trimmed.match(/^([+-]?\d+(?:\.\d+)?)/);
  return match ? Number(match[1]) <= 0 : false;
}

export function isStrugglingSession(session: PlaybackSession | null): boolean {
  return Boolean(
    session &&
      (session.diagnosis.is_transcoding ||
        session.state === "buffering" ||
        (session.diagnosis.transcode_speed !== null && session.diagnosis.transcode_speed < 1)),
  );
}

function buildDownloadNotice(downloads: DownloadItem[], t: TFunction): ChatNotice | null {
  if (downloads.length === 0) return null;
  const titleOf = (item: DownloadItem) => item.clean_title || item.title || item.name;

  const stuck = downloads.filter((item) => item.stuck);
  if (stuck.length > 0) {
    return {
      id: "stuck",
      title:
        stuck.length === 1
          ? t("home.mobileNotice.stuckOne", { title: titleOf(stuck[0]) })
          : t("home.mobileNotice.stuckMany", { count: stuck.length }),
    };
  }

  const lead = downloads[0];
  const rawPct = Number(lead.progress ?? 0);
  const pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
  const importing = isImportingDownloadItem(lead);
  const idle =
    !importing &&
    pct <= 0 &&
    isIdleDownloadSpeedFallback(
      lead.download_speed > 0 ? lead.download_speed : lead.download_speed_human,
    );

  if (downloads.length > 1) {
    return {
      id: "download",
      title: t("home.mobileNotice.downloadingMany", { count: downloads.length }),
      progress: pct,
    };
  }
  if (importing) {
    return { id: "download", title: t("home.mobileNotice.importing", { title: titleOf(lead) }) };
  }
  if (idle) {
    return { id: "download", title: t("home.mobileNotice.waiting", { title: titleOf(lead) }) };
  }
  return {
    id: "download",
    title: titleOf(lead),
    detail: `${Math.round(pct)}%`,
    progress: pct,
  };
}

/** Everything worth a notice right now, most urgent first. */
export function buildChatNotices(data: ChatNoticeData, t: TFunction): ChatNotice[] {
  const notices: ChatNotice[] = [];
  if (data.streamMaintenance) {
    notices.push({ id: "service", title: t("home.mobileNotice.serviceDown") });
  }
  if (data.ownerReply) {
    notices.push({
      id: "ownerReply",
      title: t("home.ownerReplyTitle", { owner: data.ownerName }),
    });
  }
  if (data.attentionCount > 0) {
    notices.push({
      id: "attention",
      title: t("home.mobileNotice.attention", { count: data.attentionCount }),
    });
  }
  if (data.session && isStrugglingSession(data.session)) {
    notices.push({
      id: "playback",
      title: `${t("home.lowQuality")} · ${data.session.title || "Plex"}`,
    });
  }
  const download = buildDownloadNotice(data.downloads, t);
  if (download) notices.push(download);
  if (data.checkup) {
    notices.push({
      id: "checkup",
      title: `${t("home.checkup.badge")} · ${data.checkup.device}`,
    });
  }
  if (data.showInstall) {
    notices.push({ id: "install", title: t("pwa.bannerTitle") });
  }
  return notices.sort((a, b) => CHAT_NOTICE_PRIORITY[a.id] - CHAT_NOTICE_PRIORITY[b.id]);
}

const NOTICE_LOOK: Record<ChatNoticeId, { Icon: typeof AlertIcon; tone: string }> = {
  service: { Icon: WrenchIcon, tone: "text-warning" },
  ownerReply: { Icon: SparklesIcon, tone: "text-accent-text" },
  attention: { Icon: ShieldIcon, tone: "text-warning" },
  playback: { Icon: AlertIcon, tone: "text-warning" },
  stuck: { Icon: AlertIcon, tone: "text-warning" },
  download: { Icon: DownloadIcon, tone: "text-accent-text" },
  checkup: { Icon: LightbulbIcon, tone: "text-warning" },
  install: { Icon: PhoneIcon, tone: "text-accent-text" },
};

export interface MobileChatNoticeSlotProps extends ChatNoticeData {
  /** False while another route is in front: nothing portaled may stay behind. */
  active?: boolean;
  /** Tucks the strip away, e.g. while the composer has focus. */
  hidden?: boolean;
  /** The full status card for the stream or the downloads, shown in the sheet. */
  renderStatusCard: (part: "session" | "downloads") => ReactNode;
  onDismissReply: () => void;
  onDismissCheckup: () => void;
  onDismissInstall: () => void;
}

/**
 * The one notice slot on the phone landing (< sm): a single 48px strip with
 * the most urgent notice. Tapping it, or the `+N` pill, opens every notice in
 * full in a bottom sheet. With nothing to say it takes no room at all.
 */
export function MobileChatNoticeSlot({
  active = true,
  hidden = false,
  renderStatusCard,
  onDismissReply,
  onDismissCheckup,
  onDismissInstall,
  ...data
}: MobileChatNoticeSlotProps) {
  const { t } = useTranslation();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [hasOpenedSheet, setHasOpenedSheet] = useState(false);
  const [installOpen, setInstallOpen] = useState(false);
  const [hasOpenedInstall, setHasOpenedInstall] = useState(false);
  const [announcement, setAnnouncement] = useState("");

  const notices = buildChatNotices(data, t);
  const lead = notices[0] ?? null;
  const extra = notices.length - 1;
  const isEmpty = notices.length === 0;

  // Say when a different notice takes the slot, not on every progress tick.
  const leadId = lead?.id ?? null;
  const leadTitle = lead?.title ?? "";
  const prevLeadIdRef = useRef(leadId);
  useEffect(() => {
    if (prevLeadIdRef.current === leadId) return;
    prevLeadIdRef.current = leadId;
    setAnnouncement(leadTitle);
  }, [leadId, leadTitle]);

  // Leaving the route, or dismissing the last notice, closes the sheet for
  // good: it must not reopen by itself when the next notice arrives.
  useEffect(() => {
    if (!active || isEmpty) setSheetOpen(false);
    if (!active) setInstallOpen(false);
  }, [active, isEmpty]);

  const openSheet = () => {
    setHasOpenedSheet(true);
    setSheetOpen(true);
  };
  const closeSheet = () => setSheetOpen(false);
  const closeInstall = () => setInstallOpen(false);

  const renderCard = (notice: ChatNotice): ReactNode => {
    switch (notice.id) {
      case "service":
        return (
          <div className="flex items-start gap-3 rounded-card bg-surface p-3.5">
            <span className="icon-tile tile-amber">
              <WrenchIcon className="h-[18px] w-[18px]" />
            </span>
            <p className="min-w-0 flex-1 self-center break-words text-subhead text-label">
              {t("home.streamTelemetryMaintenance")}
            </p>
          </div>
        );
      case "ownerReply":
        return data.ownerReply ? (
          <OwnerReplyNoticeCard
            ownerReply={data.ownerReply}
            ownerName={data.ownerName}
            onDismiss={onDismissReply}
          />
        ) : null;
      case "attention":
        return (
          <ChatLink
            to="/admin"
            className="row-press flex min-h-[44px] items-center gap-3 rounded-card bg-surface p-3.5"
          >
            <span className="icon-tile tile-amber">
              <ShieldIcon className="h-[18px] w-[18px]" />
            </span>
            <span className="min-w-0 flex-1 break-words text-subhead font-semibold text-label">
              {notice.title}
            </span>
            <ChevronRight className="h-4 w-4 shrink-0 text-label-3" />
          </ChatLink>
        );
      case "playback":
        return renderStatusCard("session");
      case "stuck":
      case "download":
        return renderStatusCard("downloads");
      case "checkup":
        return data.checkup ? (
          <PlaybackCheckupNoticeCard checkup={data.checkup} onDismiss={onDismissCheckup} />
        ) : null;
      case "install":
        return (
          <div className="rounded-card bg-surface p-3.5">
            <div className="flex items-start gap-3">
              <span className="icon-tile tile-orange">
                <PhoneIcon className="h-[18px] w-[18px]" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block break-words text-subhead font-semibold text-label">
                  {t("pwa.bannerTitle")}
                </span>
                <span className="block break-words text-footnote text-label-2">
                  {t("pwa.bannerSub")}
                </span>
              </span>
              <button
                type="button"
                onClick={onDismissInstall}
                aria-label={t("pwa.bannerDismiss")}
                className="-mr-2 -mt-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 transition-[transform,background-color,color] hover:bg-fill-2 hover:text-label active:scale-90"
              >
                <XIcon className="h-4 w-4" />
              </button>
            </div>
            <button
              type="button"
              onClick={() => {
                closeSheet();
                setHasOpenedInstall(true);
                setInstallOpen(true);
              }}
              className="btn btn-tinted mt-2.5 min-h-[44px] w-full text-footnote"
            >
              {t("pwa.bannerHow")}
            </button>
          </div>
        );
    }
  };

  const LeadIcon = lead ? NOTICE_LOOK[lead.id].Icon : null;

  return (
    <>
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </div>

      {lead && LeadIcon && !hidden && (
        <section
          aria-label={t("home.mobileNotice.regionLabel")}
          className="relative flex min-h-[48px] items-stretch overflow-hidden rounded-card bg-surface sm:hidden"
        >
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={openSheet}
            className="row-press flex min-h-[48px] min-w-0 flex-1 items-center gap-2.5 px-3.5 py-1.5 text-left focus-visible:outline-offset-[-2px]"
          >
            <LeadIcon className={`h-[18px] w-[18px] shrink-0 ${NOTICE_LOOK[lead.id].tone}`} />
            <span className="min-w-0 flex-1 truncate text-subhead font-medium text-label">
              {lead.title}
            </span>
            {lead.detail && (
              <span className="shrink-0 text-footnote tabular-nums text-label-2">
                {lead.detail}
              </span>
            )}
            {extra === 0 && <ChevronRight className="h-4 w-4 shrink-0 text-label-3" />}
          </button>
          {extra > 0 && (
            <button
              type="button"
              aria-haspopup="dialog"
              aria-label={t("home.mobileNotice.moreAria", { count: extra })}
              onClick={openSheet}
              className="row-press flex min-h-[48px] min-w-[52px] shrink-0 items-center justify-center pr-1.5 focus-visible:outline-offset-[-2px]"
            >
              <span className="rounded-full bg-fill-2 px-2.5 py-1 text-caption font-semibold tabular-nums text-label">
                +{extra}
              </span>
            </button>
          )}
          {lead.progress !== undefined && (
            <span
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(lead.progress)}
              aria-label={t("chat.widgets.progressLabel", { title: lead.title })}
              className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-fill-2"
            >
              <span
                aria-hidden="true"
                className="block h-full w-full origin-left bg-accent transition-transform duration-1000 ease-smooth"
                style={{ transform: `scaleX(${lead.progress / 100})` }}
              />
            </span>
          )}
        </section>
      )}

      {active && hasOpenedSheet && (
        <LazySheetSlot chunk={Sheet} open={sheetOpen && !isEmpty} onClose={closeSheet}>
          <Sheet
            open={sheetOpen && !isEmpty}
            onClose={closeSheet}
            title={t("home.mobileNotice.regionLabel")}
          >
            <ul className="flex flex-col gap-3">
              {notices.map((notice) => (
                <li key={notice.id}>{renderCard(notice)}</li>
              ))}
            </ul>
          </Sheet>
        </LazySheetSlot>
      )}

      {active && hasOpenedInstall && (
        <LazySheetSlot chunk={PWAInstallModal} open={installOpen} onClose={closeInstall}>
          <PWAInstallModal isOpen={installOpen} onClose={closeInstall} />
        </LazySheetSlot>
      )}
    </>
  );
}
