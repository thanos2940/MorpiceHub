import { useState } from "react";
import { useTranslation } from "react-i18next";

import type { ChatWidget } from "../../api";
import { ChatLink } from "../ChatNavigationContext";
import { sliceWidgetItems } from "../../utils/chatWidgets";
import { formatShortDate } from "../../utils/dateFormat";
import {
  localizePlaybackState,
  localizeWhatsNewPartial,
  resolvePlaybackReasons,
} from "../../utils/widgetI18n";
import { ChatActionButton } from "../ChatBusyContext";
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  HistoryIcon,
  LightbulbIcon,
  SearchIcon,
  SparklesIcon,
  TvIcon,
  WrenchIcon,
} from "../Icons";

type PlaybackData = Extract<ChatWidget, { kind: "playback" }>;
type WhatsNewData = Extract<ChatWidget, { kind: "whats_new" }>;
type PlaybackHistoryData = Extract<ChatWidget, { kind: "playback_history" }>;

export type ChatListWidgetData = PlaybackData | WhatsNewData | PlaybackHistoryData;

export function PlaybackWidget({ widget }: { widget: PlaybackData }) {
  const { t } = useTranslation();

  const tileTone =
    widget.severity === "problem"
      ? "tile-red"
      : widget.severity === "degraded" || widget.is_transcoding
        ? "tile-amber"
        : "tile-green";
  const pillTone =
    widget.severity === "problem"
      ? "tag-red"
      : widget.is_transcoding
        ? "tag-amber"
        : "tag-green";

  const resolutionLine =
    widget.source_resolution && widget.stream_resolution && widget.is_transcoding
      ? `${widget.source_resolution} → ${widget.stream_resolution}`
      : widget.stream_resolution || widget.source_resolution || null;

  const stateLabel = localizePlaybackState(widget.state, t);
  const displayReasons = resolvePlaybackReasons(widget.reason_codes, widget.reasons, t);

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span className={`icon-tile ${tileTone}`}>
            <TvIcon className="h-[18px] w-[18px]" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="line-clamp-2 break-words text-body font-semibold text-label" title={widget.title}>
              {widget.title}
            </h2>
            <p className="mt-0.5 break-words text-footnote text-label-2">
              {[widget.player, stateLabel].filter(Boolean).join(" · ")}
            </p>
          </div>
        </div>

        <span className={`tag tag-wrap self-start sm:shrink-0 ${pillTone}`}>
          {widget.is_transcoding
            ? t("chat.widgets.transcoding")
            : t("chat.widgets.directPlay")}
        </span>
      </div>

      {(resolutionLine || widget.transcode_speed != null) && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2 text-footnote text-label-2">
          {resolutionLine && <span className="tag tag-gray font-mono">{resolutionLine}</span>}
          {widget.transcode_speed != null && (
            <span className="tabular-nums">
              {t("chat.widgets.speedLabel", { speed: widget.transcode_speed })}
            </span>
          )}
        </div>
      )}

      {displayReasons.length > 0 && (
        <ul className="mt-2.5 list-disc space-y-1 pl-5 text-footnote text-label-2">
          {displayReasons.map((reason, idx) => (
            <li key={`${reason}-${idx}`}>{reason}</li>
          ))}
        </ul>
      )}

      {widget.guide_id && (
        <ChatLink
          to={`/guides/${widget.guide_id}`}
          aria-label={`${t("chat.widgets.openGuide")} — ${widget.title}`}
          className="btn btn-sm btn-tinted mt-3 inline-flex gap-1.5"
        >
          <span>{t("chat.widgets.openGuide")}</span>
          <ChevronRight className="h-3.5 w-3.5" />
        </ChatLink>
      )}
    </section>
  );
}

export function WhatsNewWidget({
  widget,
  onActionPrompt,
  disabled,
}: {
  widget: WhatsNewData;
  onActionPrompt?: (prompt: string) => void;
  disabled: boolean;
}) {
  const { t, i18n } = useTranslation();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";
  const [showAllRecent, setShowAllRecent] = useState(false);
  const [showAllUpcoming, setShowAllUpcoming] = useState(false);
  const recent = widget.recently_added ?? [];
  const upcoming = widget.upcoming ?? [];
  const recentSlice = sliceWidgetItems(recent, showAllRecent);
  const upcomingSlice = sliceWidgetItems(upcoming, showAllUpcoming);
  const totalCount = recent.length + upcoming.length;
  const partialNotice = localizeWhatsNewPartial(widget.partial_sources, widget.partial, t);

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="icon-tile tile-orange">
            <SparklesIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="min-w-0 break-words text-body font-semibold text-label">
            {t("chat.widgets.whatsNewTitle", { defaultValue: "New & coming soon" })}
          </h2>
        </div>
        {totalCount > 0 && <span className="tag tag-orange tabular-nums">{totalCount}</span>}
      </div>

      {partialNotice && (
        <p className="mt-2.5 text-footnote text-warning">{partialNotice}</p>
      )}

      {totalCount === 0 ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.whatsNewEmpty", {
            defaultValue: "Nothing new or upcoming right now.",
          })}
        </p>
      ) : (
        <div className="mt-3 space-y-3">
          {recent.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-caption font-medium uppercase tracking-[0.04em] text-label-3">
                {t("chat.widgets.recentlyAddedLabel", { defaultValue: "Recently added on Plex" })}
              </p>
              <ul className="group-list bg-surface-2">
                {recentSlice.visibleItems.map((item, idx) => {
                  const title = item.title || t("chat.widgets.unknownTitle");
                  const addedText = formatShortDate(item.added_at, lang);
                  return (
                    <li
                      key={`recent-${title}-${idx}`}
                      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3.5 py-2.5"
                    >
                      <div className="min-w-0 flex-1 basis-40">
                        <p className="line-clamp-2 break-words text-subhead font-semibold text-label" title={title}>
                          {title}
                          {item.year ? (
                            <span className="ml-1.5 font-normal text-label-3">({item.year})</span>
                          ) : null}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <span className="tag tag-gray">
                            {item.media_type === "movie"
                              ? t("chat.widgets.movie")
                              : t("chat.widgets.show")}
                          </span>
                          {addedText && (
                            <span className="text-caption text-label-3">{addedText}</span>
                          )}
                        </div>
                      </div>
                      {onActionPrompt && (
                        <ChatActionButton
                          type="button"
                          disabled={disabled}
                          onClick={() =>
                            onActionPrompt(
                              t("chat.widgets.checkItemPrompt", {
                                title,
                                defaultValue: `Check status and Greek subtitles for ${title}`,
                              }),
                            )
                          }
                          aria-label={`${t("chat.widgets.checkItem", { defaultValue: "Check" })} — ${title}`}
                          className="btn min-h-[44px] shrink-0 btn-tinted gap-1.5 px-3 text-footnote"
                        >
                          <SearchIcon className="h-3.5 w-3.5" />
                          <span>{t("chat.widgets.checkItem", { defaultValue: "Check" })}</span>
                        </ChatActionButton>
                      )}
                    </li>
                  );
                })}
              </ul>
              {recentSlice.hasOverflow && (
                <button
                  type="button"
                  aria-expanded={showAllRecent}
                  onClick={() => setShowAllRecent((v) => !v)}
                  className="btn min-h-[44px] w-full btn-gray justify-center gap-1.5 text-footnote"
                >
                  {showAllRecent ? (
                    <>
                      <ChevronUp className="h-3.5 w-3.5" />
                      <span>{t("chat.widgets.showLessItems", { defaultValue: "Show less" })}</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown className="h-3.5 w-3.5" />
                      <span>
                        {t("chat.widgets.showMoreItems", {
                          count: recentSlice.hiddenCount,
                          defaultValue: `Show ${recentSlice.hiddenCount} more`,
                        })}
                      </span>
                    </>
                  )}
                </button>
              )}
            </div>
          )}

          {upcoming.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-caption font-medium uppercase tracking-[0.04em] text-label-3">
                {t("chat.widgets.upcomingLabel", { defaultValue: "Coming soon" })}
              </p>
              <ul className="group-list bg-surface-2">
                {upcomingSlice.visibleItems.map((item, idx) => {
                  const title = item.title || t("chat.widgets.unknownTitle");
                  const dateText = formatShortDate(item.release_date, lang);
                  const epCode =
                    item.season != null && item.episode != null
                      ? `S${String(item.season).padStart(2, "0")}E${String(item.episode).padStart(2, "0")}`
                      : null;
                  return (
                    <li
                      key={`upcoming-${title}-${epCode ?? idx}-${idx}`}
                      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3.5 py-2.5"
                    >
                      <div className="min-w-0 flex-1 basis-40">
                        <p className="line-clamp-2 break-words text-subhead font-semibold text-label" title={title}>
                          {title}
                          {epCode ? (
                            <span className="ml-1.5 font-mono text-footnote font-normal text-label-2">
                              {epCode}
                            </span>
                          ) : item.year ? (
                            <span className="ml-1.5 font-normal text-label-3">({item.year})</span>
                          ) : null}
                        </p>
                        {item.episode_title && (
                          <p className="line-clamp-2 break-words text-footnote text-label-2">
                            {item.episode_title}
                          </p>
                        )}
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <span className="tag tag-gray">
                            {item.media_type === "movie"
                              ? t("chat.widgets.movie")
                              : t("chat.widgets.show")}
                          </span>
                          {item.has_file ? (
                            <span className="tag tag-green">
                              {t("chat.widgets.releaseReady", { defaultValue: "Ready" })}
                            </span>
                          ) : (
                            <span className="tag tag-blue">
                              {t("chat.widgets.releaseMonitored", { defaultValue: "Monitored" })}
                            </span>
                          )}
                          {dateText && (
                            <span className="text-caption text-label-3">{dateText}</span>
                          )}
                        </div>
                      </div>
                      {item.has_file && onActionPrompt && (
                        <ChatActionButton
                          type="button"
                          disabled={disabled}
                          onClick={() =>
                            onActionPrompt(
                              t("chat.widgets.checkItemPrompt", {
                                title,
                                defaultValue: `Check status and Greek subtitles for ${title}`,
                              }),
                            )
                          }
                          aria-label={`${t("chat.widgets.checkItem", { defaultValue: "Check" })} — ${title}`}
                          className="btn min-h-[44px] shrink-0 btn-tinted gap-1.5 px-3 text-footnote"
                        >
                          <SearchIcon className="h-3.5 w-3.5" />
                          <span>{t("chat.widgets.checkItem", { defaultValue: "Check" })}</span>
                        </ChatActionButton>
                      )}
                    </li>
                  );
                })}
              </ul>
              {upcomingSlice.hasOverflow && (
                <button
                  type="button"
                  aria-expanded={showAllUpcoming}
                  onClick={() => setShowAllUpcoming((v) => !v)}
                  className="btn min-h-[44px] w-full btn-gray justify-center gap-1.5 text-footnote"
                >
                  {showAllUpcoming ? (
                    <>
                      <ChevronUp className="h-3.5 w-3.5" />
                      <span>{t("chat.widgets.showLessItems", { defaultValue: "Show less" })}</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown className="h-3.5 w-3.5" />
                      <span>
                        {t("chat.widgets.showMoreItems", {
                          count: upcomingSlice.hiddenCount,
                          defaultValue: `Show ${upcomingSlice.hiddenCount} more`,
                        })}
                      </span>
                    </>
                  )}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function PlaybackHistoryWidget({
  widget,
  onActionPrompt,
  disabled,
}: {
  widget: PlaybackHistoryData;
  onActionPrompt?: (prompt: string) => void;
  disabled: boolean;
}) {
  const { t, i18n } = useTranslation();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";
  const [showAllItems, setShowAllItems] = useState(false);
  const items = widget.items ?? [];
  const itemsSlice = sliceWidgetItems(items, showAllItems);
  const checkup = widget.checkup;
  const showTroubleshoot = Boolean((checkup || widget.had_transcode) && onActionPrompt);

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="icon-tile tile-blue">
            <HistoryIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="min-w-0 break-words text-body font-semibold text-label">
            {t("chat.widgets.playbackHistoryTitle", { defaultValue: "Recent playback history" })}
          </h2>
        </div>
        {items.length > 0 && <span className="tag tag-blue tabular-nums">{items.length}</span>}
      </div>

      {checkup && (
        <div className="mt-3 rounded-[14px] bg-warning/[0.11] p-3">
          <div className="flex items-start gap-2.5">
            <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-warning/[0.18] text-warning">
              <LightbulbIcon className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-subhead font-semibold text-label">
                {t(`home.checkup.${checkup.kind}Title`, {
                  device: checkup.device ?? "Plex",
                  count: checkup.count ?? 1,
                  from_res: checkup.from_res ?? "",
                  to_res: checkup.to_res ?? "",
                  codec: checkup.codec ?? "DTS",
                  defaultValue: t("chat.widgets.checkupFallbackTitle", {
                    defaultValue: "Recurring playback issue detected",
                  }),
                })}
              </p>
              <p className="mt-0.5 text-footnote text-label-2">
                {t(`home.checkup.${checkup.kind}Blurb`, {
                  device: checkup.device ?? "Plex",
                  count: checkup.count ?? 1,
                  from_res: checkup.from_res ?? "",
                  to_res: checkup.to_res ?? "",
                  codec: checkup.codec ?? "DTS",
                  defaultValue: t("chat.widgets.checkupFallbackBlurb", {
                    defaultValue:
                      "Some of your recent streams were transcoded. Check your Plex player settings.",
                  }),
                })}
              </p>
              {checkup.guide_id && (
                <ChatLink
                  to={`/guides/${checkup.guide_id}`}
                  className="btn mt-2 inline-flex min-h-[44px] gap-1 bg-warning/15 px-3 text-footnote text-warning hover:bg-warning/[0.18] active:bg-warning/20"
                >
                  <span>{t("chat.widgets.openGuide", { defaultValue: "View fix guide" })}</span>
                  <ChevronRight className="h-3.5 w-3.5" />
                </ChatLink>
              )}
            </div>
          </div>
        </div>
      )}

      {items.length === 0 ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.playbackHistoryEmpty", {
            defaultValue: "No recent playback history found.",
          })}
        </p>
      ) : (
        <div className="mt-3 space-y-1.5">
          <ul className="group-list bg-surface-2">
            {itemsSlice.visibleItems.map((item, idx) => {
              const watchedText = formatShortDate(item.watched_at, lang);
              const pct =
                item.percent_complete != null && Number.isFinite(Number(item.percent_complete))
                  ? Math.round(Number(item.percent_complete))
                  : null;
              return (
                <li key={`${item.title}-${idx}`} className="px-3.5 py-2.5">
                  <div className="flex flex-col items-start gap-1.5 sm:flex-row sm:justify-between sm:gap-2">
                    <p className="min-w-0 max-w-full sm:flex-1 line-clamp-2 break-words text-subhead font-semibold text-label" title={item.title}>
                      {item.title}
                    </p>
                    <span className={`tag tag-wrap sm:shrink-0 ${item.is_transcoding ? "tag-amber" : "tag-green"}`}>
                      {item.is_transcoding
                        ? t("chat.widgets.transcoding")
                        : t("chat.widgets.directPlay")}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-label-3">
                    {item.player && <span className="min-w-0 break-words text-label-2">{item.player}</span>}
                    {pct != null && (
                      <span>
                        {t("chat.widgets.watchedProgress", {
                          percent: pct,
                          defaultValue: `${pct}% watched`,
                        })}
                      </span>
                    )}
                    {watchedText && <span>{watchedText}</span>}
                  </div>
                </li>
              );
            })}
          </ul>
          {itemsSlice.hasOverflow && (
            <button
              type="button"
              aria-expanded={showAllItems}
              onClick={() => setShowAllItems((v) => !v)}
              className="btn min-h-[44px] w-full btn-gray justify-center gap-1.5 text-footnote"
            >
              {showAllItems ? (
                <>
                  <ChevronUp className="h-3.5 w-3.5" />
                  <span>{t("chat.widgets.showLessItems", { defaultValue: "Show less" })}</span>
                </>
              ) : (
                <>
                  <ChevronDown className="h-3.5 w-3.5" />
                  <span>
                    {t("chat.widgets.showMoreItems", {
                      count: itemsSlice.hiddenCount,
                      defaultValue: `Show ${itemsSlice.hiddenCount} more`,
                    })}
                  </span>
                </>
              )}
            </button>
          )}
        </div>
      )}

      {showTroubleshoot && (
        <div className="mt-3 flex flex-wrap gap-2">
          <ChatActionButton
            type="button"
            disabled={disabled}
            onClick={() =>
              onActionPrompt?.(
                t("chat.widgets.troubleshootPlaybackPrompt", {
                  defaultValue:
                    "Help me fix the transcoding or quality issues in my recent playback history.",
                }),
              )
            }
            className="btn min-h-[44px] btn-tinted gap-1.5 px-3.5 text-footnote"
          >
            <WrenchIcon className="h-3.5 w-3.5" />
            <span>
              {t("chat.widgets.troubleshootPlayback", { defaultValue: "Troubleshoot playback" })}
            </span>
          </ChatActionButton>
        </div>
      )}
    </section>
  );
}

export default function ChatListWidget({
  widget,
  onActionPrompt,
  disabled,
}: {
  widget: ChatListWidgetData;
  onActionPrompt?: (prompt: string) => void;
  disabled: boolean;
}) {
  switch (widget.kind) {
    case "playback":
      return <PlaybackWidget widget={widget} />;
    case "whats_new":
      return (
        <WhatsNewWidget
          widget={widget}
          onActionPrompt={onActionPrompt}
          disabled={disabled}
        />
      );
    case "playback_history":
      return (
        <PlaybackHistoryWidget
          widget={widget}
          onActionPrompt={onActionPrompt}
          disabled={disabled}
        />
      );
    default:
      return null;
  }
}
