import { memo, Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { ChatLink } from "./ChatNavigationContext";

import {
  api,
  ApiError,
  NetworkError,
  RequestTimeoutError,
  resolveApiErrorCodeMessage,
  type ChatWidget,
  type QuotaMeter,
  type StuckReason,
} from "../api";
import { useAppConfig } from "../appConfig";
import { ProgressBar } from "./Motion";
import { formatShortDate } from "../utils/dateFormat";
import {
  getActiveDownloadSpeed,
  humanEtaLabel,
  isGreekSubtitleTrack,
  resolveDownloadPresentation,
} from "../utils/media";
import {
  resolveQuotaWatchlistStatus,
  sliceWidgetItems,
  type ResolvedEscalationState,
} from "../utils/chatWidgets";
import {
  localizePlaybackState,
  localizeSubtitleSummaryNote,
  localizeWhatsNewPartial,
  resolvePlaybackReasons,
} from "../utils/widgetI18n";
import { localizeTrackLabel } from "../utils/statusMappers";
import { useStuckCopy } from "./StuckNotice";
import {
  AlertIcon,
  BookmarkIcon,
  CheckIcon,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  SendIcon,
  DownloadIcon,
  ExternalLinkIcon,
  HistoryIcon,
  LightbulbIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  SlidersIcon,
  SparklesIcon,
  Spinner,
  SubtitlesIcon,
  TrashIcon,
  TvIcon,
  WrenchIcon,
} from "./Icons";
import { ChatActionButton } from "./ChatBusyContext";
import { ChunkErrorBoundary, retryableLazy as lazy } from "./ChunkErrorBoundary";
import { Poster } from "./Poster";
import { QuotaMeterRow } from "./QuotaMeterRow";

type MediaStatusData = Extract<ChatWidget, { kind: "media_status" }>;
type QuotaWatchlistData = Extract<ChatWidget, { kind: "quota_watchlist" }>;
type DownloadsData = Extract<ChatWidget, { kind: "downloads" }>;
type PlaybackData = Extract<ChatWidget, { kind: "playback" }>;
type SubtitlesStatusData = Extract<ChatWidget, { kind: "subtitles_status" }>;
type MediaTracksData = Extract<ChatWidget, { kind: "media_tracks" }>;
type WhatsNewData = Extract<ChatWidget, { kind: "whats_new" }>;
type PlaybackHistoryData = Extract<ChatWidget, { kind: "playback_history" }>;

const AdminChatWidget = lazy(() =>
  import("./AdminChatWidgets").then((m) => ({ default: m.AdminChatWidget })),
);

function AdminWidgetFallback() {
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

export { isGreekSubtitleTrack };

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
          case "media_status":
            return (
              <MediaStatusWidget
                key={key}
                widget={widget}
                onActionPrompt={onActionPrompt}
                onEscalate={onEscalate}
                canRequest={canRequest}
                disabled={disabled}
              />
            );
          case "quota_watchlist":
            return (
              <QuotaWatchlistWidget
                key={key}
                widget={widget}
                onEscalate={onEscalate}
                disabled={disabled}
              />
            );
          case "downloads":
            return (
              <DownloadsWidget
                key={key}
                widget={widget}
                onEscalate={onEscalate}
                disabled={disabled}
              />
            );
          case "playback":
            return <PlaybackWidget key={key} widget={widget} />;
          case "subtitles_status":
            return (
              <SubtitlesStatusWidget
                key={key}
                widget={widget}
                onActionPrompt={onActionPrompt}
                disabled={disabled}
              />
            );
          case "media_tracks":
            return (
              <MediaTracksWidget
                key={key}
                widget={widget}
                onActionPrompt={onActionPrompt}
                disabled={disabled}
              />
            );
          case "whats_new":
            return (
              <WhatsNewWidget
                key={key}
                widget={widget}
                onActionPrompt={onActionPrompt}
                disabled={disabled}
              />
            );
          case "playback_history":
            return (
              <PlaybackHistoryWidget
                key={key}
                widget={widget}
                onActionPrompt={onActionPrompt}
                disabled={disabled}
              />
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

function MediaStatusWidget({
  widget,
  onActionPrompt,
  onEscalate,
  canRequest = false,
  disabled,
}: {
  widget: MediaStatusData;
  onActionPrompt?: (prompt: string) => void;
  onEscalate?: (summary: string) => void;
  canRequest?: boolean;
  disabled: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { owner_name: ownerName } = useAppConfig();
  const getStuckCopy = useStuckCopy();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";

  const dl = widget.downloading;
  const canWatch = Boolean(widget.on_server && widget.plex_url);
  const canCheckSubs = Boolean(widget.on_server && onActionPrompt);
  const showRequestAction = Boolean(
    canRequest && !widget.on_server && !widget.in_library && !widget.held_by_limit && onActionPrompt,
  );
  const canSearchAgain = Boolean(
    canRequest && widget.in_library && !widget.on_server && !dl && onActionPrompt,
  );
  const hasActions = canWatch || canCheckSubs || showRequestAction || canSearchAgain;

  const eta = dl?.eta ? humanEtaLabel(dl.eta, lang) : null;
  const dlPresentation = dl
    ? resolveDownloadPresentation(
        {
          progress: dl.progress_percent,
          speed: dl.speed,
          state: dl.status,
          stuck: dl.stuck,
        },
        t,
        {
          activeBadgeLabel: t("chat.widgets.statusDownloading"),
          importingFullProgress: true,
        },
      )
    : null;
  const isStuckDl = Boolean(dlPresentation?.isStuck);
  const isImportingDl = Boolean(dlPresentation?.isImporting);
  const stuckBlurb =
    dl && (dl.stuck || dl.stuck_reason || dl.stuck_explanation)
      ? getStuckCopy(dl.stuck_reason as StuckReason | null | undefined, dl.stuck_explanation).blurb
      : null;
  const displayProgress = dlPresentation?.progress ?? 0;
  const isIdleDl = Boolean(dlPresentation?.isIdle);
  const activeSpeed = dl ? getActiveDownloadSpeed(dl.speed) : null;

  let statusTagClass = "tag-gray";
  let statusLabel = t("chat.widgets.statusNotOnServer");
  if (dlPresentation) {
    statusTagClass = dlPresentation.badgeClass;
    statusLabel = dlPresentation.badgeLabel;
  } else if (widget.on_server) {
    statusTagClass = "tag-green";
    statusLabel = t("chat.widgets.statusAvailable");
  } else if (widget.held_by_limit) {
    statusTagClass = "tag-amber";
    statusLabel = t("chat.widgets.statusHeld");
  } else if (widget.in_library) {
    statusTagClass = "tag-blue";
    statusLabel = t("chat.widgets.statusInLibrary");
  }

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex gap-3.5">
        <Poster src={widget.poster} alt={widget.title} iconClassName="h-5 w-5" />

        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-2 text-body font-semibold text-label" title={widget.title}>
            {widget.title}
          </h2>
          <p className="mt-0.5 text-subhead text-label-2">
            {[
              widget.year,
              widget.media_type === "movie" ? t("chat.widgets.movie") : t("chat.widgets.show"),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>

          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className={`tag ${statusTagClass}`}>
              {dlPresentation?.hasActiveGlow && (
                <span
                  aria-hidden="true"
                  className="dot-live h-1.5 w-1.5 rounded-full bg-current"
                />
              )}
              {statusLabel}
            </span>
            {widget.resolution && (
              <span className="tag tag-gray font-mono">{widget.resolution}</span>
            )}
          </div>
        </div>
      </div>

      {dl && (
        <div className="mt-3.5">
          <div className="flex items-baseline justify-between gap-3 text-footnote">
            <span className="min-w-0 whitespace-normal break-words text-label-2">
              {isStuckDl ? (
                <span className="text-warning">
                  {t("requests.stoppedAt", { progress: Math.round(displayProgress) })}
                </span>
              ) : (
                <>
                  {isImportingDl || isIdleDl
                    ? dlPresentation?.sublineFallback
                    : eta
                      ? t("now.timeLeft", { time: eta })
                      : dlPresentation?.sublineFallback}
                  {!isImportingDl && !isIdleDl && activeSpeed && (
                    <span className="tabular-nums text-label-3"> · {activeSpeed}</span>
                  )}
                </>
              )}
            </span>
            <span className={`shrink-0 font-semibold tabular-nums ${isStuckDl ? "text-warning" : isImportingDl ? "text-info" : "text-label"}`}>
              {Math.round(displayProgress)}%
            </span>
          </div>
          <ProgressBar
            className="mt-1.5"
            toneClass={isStuckDl ? "hub-progress-warn" : isImportingDl ? "hub-progress-info" : ""}
            value={displayProgress}
            max={100}
            ariaLabel={t("chat.widgets.progressLabel", { title: widget.title })}
          />
          {stuckBlurb && (
            <p className="mt-2 text-footnote text-warning">{stuckBlurb}</p>
          )}
          {dl.needs_owner && onEscalate && (
            <ChatActionButton
              type="button"
              disabled={disabled}
              onClick={() =>
                onEscalate(t("chat.widgets.downloadStuckPrompt", { title: widget.title }))
              }
              aria-label={`${t("chat.widgets.notifyOwner", { owner: ownerName })} — ${widget.title}`}
              className="btn btn-sm btn-gray mt-2.5 gap-1.5"
            >
              <SendIcon className="h-3.5 w-3.5 shrink-0" />
              <span>{t("chat.widgets.notifyOwner", { owner: ownerName })}</span>
            </ChatActionButton>
          )}
        </div>
      )}

      {widget.seasons && widget.seasons.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-1.5">
          {widget.seasons.map((s) => {
            const have = s.episode_file_count ?? 0;
            const total = s.episode_count ?? 0;
            const complete = total > 0 && have >= total;
            return (
              <li key={s.season}>
                <span className={`tag ${complete ? "tag-green" : "tag-gray"} tabular-nums`}>
                  {t("chat.widgets.seasonSummary", { season: s.season, have, total })}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {hasActions && (
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-sep pt-3">
          {canWatch && (
            <a
              href={widget.plex_url!}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`${t("chat.widgets.watchOnPlex")} — ${widget.title}`}
              className="btn btn-sm btn-filled gap-1.5"
            >
              <PlayIcon className="h-3.5 w-3.5 fill-current" />
              <span>{t("chat.widgets.watchOnPlex")}</span>
              <ExternalLinkIcon className="h-3.5 w-3.5 opacity-80" />
            </a>
          )}
          {canCheckSubs && (
            <ChatActionButton
              type="button"
              disabled={disabled}
              onClick={() =>
                onActionPrompt?.(t("chat.widgets.checkSubtitlesPrompt", { title: widget.title }))
              }
              aria-label={`${t("chat.widgets.checkSubtitles")} — ${widget.title}`}
              className="btn btn-sm btn-tinted gap-1.5"
            >
              <SubtitlesIcon className="h-4 w-4 shrink-0" />
              <span>{t("chat.widgets.checkSubtitles")}</span>
            </ChatActionButton>
          )}
          {showRequestAction && (
            <ChatActionButton
              type="button"
              disabled={disabled}
              onClick={() =>
                onActionPrompt?.(t("chat.widgets.requestPrompt", { title: widget.title }))
              }
              aria-label={`${t("chat.widgets.requestTitle")} — ${widget.title}`}
              className="btn btn-sm btn-filled gap-1.5"
            >
              <PlusIcon className="h-4 w-4 shrink-0" />
              <span>{t("chat.widgets.requestTitle")}</span>
            </ChatActionButton>
          )}
          {canSearchAgain && (
            <ChatActionButton
              type="button"
              disabled={disabled}
              onClick={() =>
                onActionPrompt?.(t("chat.widgets.searchAgainPrompt", { title: widget.title }))
              }
              aria-label={`${t("chat.widgets.searchAgain")} — ${widget.title}`}
              className="btn btn-sm btn-gray gap-1.5"
            >
              <SearchIcon className="h-4 w-4 shrink-0" />
              <span>{t("chat.widgets.searchAgain")}</span>
            </ChatActionButton>
          )}
        </div>
      )}
    </section>
  );
}

function QuotaWatchlistWidget({
  widget,
  onEscalate,
  disabled,
}: {
  widget: QuotaWatchlistData;
  onEscalate?: (summary: string) => void;
  disabled: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { owner_name: ownerName } = useAppConfig();
  const getStuckCopy = useStuckCopy();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";

  const [quotaState, setQuotaState] = useState<{
    limited: boolean;
    movie_quota: QuotaMeter | null | undefined;
    show_quota: QuotaMeter | null | undefined;
  }>(() => ({
    limited: widget.limited,
    movie_quota: widget.movie_quota,
    show_quota: widget.show_quota,
  }));
  const [removingKeys, setRemovingKeys] = useState<Record<string, boolean>>({});
  const [removedKeys, setRemovedKeys] = useState<Record<string, boolean>>({});
  const [errorMap, setErrorMap] = useState<Record<string, string>>({});
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    setQuotaState({
      limited: widget.limited,
      movie_quota: widget.movie_quota,
      show_quota: widget.show_quota,
    });
  }, [widget.limited, widget.movie_quota, widget.show_quota]);

  const handleRemove = async (
    item: QuotaWatchlistData["items"][number],
    itemKey: string,
  ) => {
    if (!item.rating_key) return;
    const ratingKey = item.rating_key.replace(/^wl-/, "");

    setRemovingKeys((prev) => ({ ...prev, [itemKey]: true }));
    setErrorMap((prev) => {
      const next = { ...prev };
      delete next[itemKey];
      return next;
    });

    try {
      const res = await api.removeWatchlistItem(ratingKey, item.title);
      setRemovedKeys((prev) => ({ ...prev, [itemKey]: true }));
      if (res.quota) {
        setQuotaState({
          limited: Boolean(res.quota.any_exceeded),
          movie_quota: res.quota.movie,
          show_quota: res.quota.show,
        });
      }
      setAnnouncement(t("chat.widgets.removedAnnouncement", { title: item.title }));
    } catch (err) {
      let msg = t("chat.widgets.removeFailed", { title: item.title });
      if (err instanceof ApiError && err.errorCode?.trim()) {
        msg = resolveApiErrorCodeMessage(
          err.errorCode.trim(),
          err.retryAfterSeconds,
          t,
          "requests.errors",
          msg,
        );
      } else if (err instanceof RequestTimeoutError) {
        msg = t("common.requestTimeout");
      } else if (err instanceof NetworkError) {
        msg = t("common.offline");
      }
      setErrorMap((prev) => ({ ...prev, [itemKey]: msg }));
    } finally {
      setRemovingKeys((prev) => ({ ...prev, [itemKey]: false }));
    }
  };

  const hasMeters = Boolean(quotaState.movie_quota || quotaState.show_quota);

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex items-center gap-2.5">
        <span className={`icon-tile ${quotaState.limited ? "tile-amber" : "tile-orange"}`}>
          <BookmarkIcon className="h-[18px] w-[18px]" />
        </span>
        <h2 className="text-body font-semibold text-label">{t("chat.widgets.quotaTitle")}</h2>
      </div>

      {quotaState.limited && (
        <div className="mt-3 flex items-start gap-2.5 rounded-[14px] bg-warning/[0.12] p-3 ring-1 ring-inset ring-warning/25">
          <AlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div className="min-w-0 flex-1 text-footnote">
            <p className="font-semibold text-warning">{t("chat.widgets.limitBannerTitle")}</p>
            <p className="mt-0.5 text-label-2">{t("chat.widgets.limitBannerBody")}</p>
          </div>
        </div>
      )}

      {hasMeters && (
        <div className="mt-3.5 space-y-3 rounded-[14px] bg-surface-2 p-3">
          {quotaState.movie_quota && (
            <QuotaMeterRow
              label={t("chat.widgets.moviesQuota")}
              meter={quotaState.movie_quota}
              lang={lang}
            />
          )}
          {quotaState.show_quota && (
            <QuotaMeterRow
              label={t("chat.widgets.showsQuota")}
              meter={quotaState.show_quota}
              lang={lang}
            />
          )}
        </div>
      )}

      <p
        role="status"
        aria-live="polite"
        className={announcement ? "mt-2.5 text-footnote text-positive" : "sr-only"}
      >
        {announcement}
      </p>

      {widget.items.length > 0 ? (
        <ul className="group-list mt-3 bg-surface-2">
          {widget.items.map((item, idx) => {
            const itemKey = item.rating_key || `${item.title}-${idx}`;
            const isRemoving = Boolean(removingKeys[itemKey]);
            const isRemoved = Boolean(removedKeys[itemKey]);
            const errMsg = errorMap[itemKey];
            const {
              resolvedStatus,
              statusTone,
              isHeld,
              isStuck,
              isImporting,
              isDownloading,
              isPartialOnServer,
            } = resolveQuotaWatchlistStatus(item);
            const isDownloadRow = !isHeld && (isDownloading || isImporting || isStuck);
            const dlPresentation = isDownloadRow
              ? resolveDownloadPresentation(
                  {
                    progress: item.progress,
                    speed: item.download_speed,
                    state: resolvedStatus,
                    stuck: isStuck,
                  },
                  t,
                  {
                    activeBadgeLabel: t("chat.widgets.itemStatus.downloading"),
                    importingFullProgress: true,
                  },
                )
              : null;
            const isStuckRow = Boolean(dlPresentation?.isStuck);
            const isImportingRow = Boolean(dlPresentation?.isImporting);
            const isIdleRow = Boolean(dlPresentation?.isIdle);
            const badgeClass = dlPresentation ? dlPresentation.badgeClass : statusTone;
            const badgeLabel = dlPresentation
              ? dlPresentation.badgeLabel
              : t(`chat.widgets.itemStatus.${resolvedStatus}`, {
                  defaultValue: t("chat.widgets.itemStatus.watchlisted"),
                });
            const hasProgress =
              typeof item.progress === "number" && Number.isFinite(item.progress);
            const showProgressBar = hasProgress || isImportingRow || isIdleRow;
            const displayProgress = dlPresentation
              ? dlPresentation.progress
              : hasProgress
                ? Math.max(0, Math.min(100, item.progress!))
                : 0;
            const eta = item.eta ? humanEtaLabel(item.eta, lang) : null;
            const activeSpeed = getActiveDownloadSpeed(item.download_speed);
            const showTelemetry = !isRemoved && isDownloadRow;
            const telemetrySummary = isStuckRow
              ? showProgressBar
                ? t("requests.stoppedAt", { progress: Math.round(displayProgress) })
                : ""
              : isImportingRow || isIdleRow
                ? (dlPresentation?.sublineFallback ?? "")
                : [eta ? t("now.timeLeft", { time: eta }) : null, activeSpeed]
                    .filter(Boolean)
                    .join(" · ") || (dlPresentation?.sublineFallback ?? "");
            const stuckBlurb =
              !isRemoved && (isStuck || item.stuck_reason || item.stuck_explanation)
                ? getStuckCopy(
                    item.stuck_reason as StuckReason | null | undefined,
                    item.stuck_explanation,
                  ).blurb
                : null;

            return (
              <li key={itemKey} className="px-3.5 py-2.5">
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <Poster
                      src={item.thumb}
                      alt={item.title}
                      className="h-12 w-8 rounded-md"
                      iconClassName="h-5 w-5"
                    />

                    <div className="min-w-0 flex-1">
                      <p
                        className={`line-clamp-2 text-subhead font-medium ${
                          isRemoved ? "text-label-3 line-through" : "text-label"
                        }`}
                        title={item.title}
                      >
                        {item.title}
                      </p>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        {item.year && (
                          <span className="text-footnote text-label-3">{item.year}</span>
                        )}
                        {isRemoved ? (
                          <span className="tag tag-green tag-wrap">
                            <CheckIcon className="h-3 w-3 shrink-0 [stroke-width:2.6]" />
                            {t("chat.widgets.removed")}
                          </span>
                        ) : (
                          <>
                            <span className={`tag tag-wrap ${badgeClass}`}>
                              {badgeLabel}
                            </span>
                            {isPartialOnServer && (
                              <span className="text-footnote text-label-3">
                                {t("chat.widgets.partialEpisodes")}
                              </span>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  {!isRemoved &&
                    ((item.on_server && item.plex_url) ||
                      item.rating_key ||
                      (item.needs_owner && onEscalate)) && (
                      <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
                        {item.on_server && item.plex_url && (
                          <a
                            href={item.plex_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`${t("chat.widgets.watchOnPlex")} — ${item.title}`}
                            className="btn btn-sm btn-filled btn-wrap gap-1.5 px-3.5"
                          >
                            <PlayIcon className="h-3.5 w-3.5 shrink-0 fill-current" />
                            <span>{t("chat.widgets.watchOnPlex")}</span>
                          </a>
                        )}
                        {item.needs_owner && onEscalate && (
                          <ChatActionButton
                            type="button"
                            disabled={disabled}
                            onClick={() =>
                              onEscalate(
                                t("chat.widgets.downloadStuckPrompt", { title: item.title }),
                              )
                            }
                            aria-label={`${t("chat.widgets.notifyOwner", { owner: ownerName })} — ${item.title}`}
                            className="btn btn-sm btn-gray btn-wrap gap-1.5 px-3.5"
                          >
                            <SendIcon className="h-3.5 w-3.5 shrink-0" />
                            <span>{t("chat.widgets.notifyOwner", { owner: ownerName })}</span>
                          </ChatActionButton>
                        )}
                        {item.rating_key && (
                          <ChatActionButton
                            type="button"
                            disabled={disabled || isRemoving}
                            onClick={() => void handleRemove(item, itemKey)}
                            aria-label={`${t("chat.widgets.remove")} ${item.title}`}
                            className="btn btn-sm btn-destructive-tinted btn-wrap gap-1.5 px-3.5"
                          >
                            {isRemoving ? (
                              <Spinner className="h-3.5 w-3.5 shrink-0" />
                            ) : (
                              <TrashIcon className="h-3.5 w-3.5 shrink-0" />
                            )}
                            <span>
                              {isRemoving ? t("chat.widgets.removing") : t("chat.widgets.remove")}
                            </span>
                          </ChatActionButton>
                        )}
                      </div>
                    )}
                </div>
                {showTelemetry && (showProgressBar || telemetrySummary) && (
                  <div className="mt-2">
                    <div className="flex items-baseline justify-between gap-3 text-footnote">
                      <span
                        className={`min-w-0 whitespace-normal break-words ${
                          isStuckRow ? "text-warning" : "text-label-2"
                        }`}
                      >
                        {telemetrySummary}
                      </span>
                      {showProgressBar && (
                        <span
                          className={`shrink-0 font-semibold tabular-nums ${
                            isStuckRow
                              ? "text-warning"
                              : isImportingRow
                                ? "text-info"
                                : "text-label"
                          }`}
                        >
                          {Math.round(displayProgress)}%
                        </span>
                      )}
                    </div>
                    {showProgressBar && (
                      <ProgressBar
                        className="mt-1"
                        toneClass={
                          isStuckRow
                            ? "hub-progress-warn"
                            : isImportingRow
                              ? "hub-progress-info"
                              : ""
                        }
                        value={displayProgress}
                        max={100}
                        ariaLabel={`${item.title} ${Math.round(displayProgress)}%`}
                      />
                    )}
                  </div>
                )}
                {stuckBlurb && (
                  <p className="mt-1.5 text-footnote text-warning">{stuckBlurb}</p>
                )}
                {errMsg && <p role="alert" className="mt-1.5 text-footnote text-danger">{errMsg}</p>}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mt-3 text-footnote text-label-3">{t("chat.widgets.watchlistEmpty")}</p>
      )}
    </section>
  );
}

function DownloadsWidget({
  widget,
  onEscalate,
  disabled,
}: {
  widget: DownloadsData;
  onEscalate?: (summary: string) => void;
  disabled: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { owner_name: ownerName } = useAppConfig();
  const getStuckCopy = useStuckCopy();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";
  const totalSpeed = getActiveDownloadSpeed(widget.total_download_speed);

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="icon-tile tile-orange">
            <DownloadIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-body font-semibold text-label">{t("chat.widgets.downloadsTitle")}</h2>
        </div>
        {totalSpeed && (
          <span className="tag tag-gray tabular-nums">
            {t("chat.widgets.totalSpeed", { speed: totalSpeed })}
          </span>
        )}
      </div>

      <ul className="mt-3 space-y-3">
        {widget.items.map((item, idx) => {
          const eta = item.eta ? humanEtaLabel(item.eta, lang) : null;
          const activeSpeed = getActiveDownloadSpeed(item.speed);
          const presentation = resolveDownloadPresentation(
            {
              progress: item.progress_percent,
              speed: item.speed,
              state: item.state,
              stuck: item.stuck,
            },
            t,
            { preserveExplicitIdleState: true, importingFullProgress: true },
          );
          const {
            isStuck,
            isImporting,
            isIdle,
            badgeClass,
            badgeLabel,
            sublineFallback,
            progress,
          } = presentation;
          const stuckBlurb =
            item.stuck || item.stuck_reason || item.stuck_explanation
              ? getStuckCopy(
                  item.stuck_reason as StuckReason | null | undefined,
                  item.stuck_explanation,
                ).blurb
              : null;
          return (
            <li
              key={`${item.title}-${idx}`}
              className="rounded-[14px] bg-surface-2 p-3"
            >
              <div className="flex items-start justify-between gap-2">
                <p className="min-w-0 flex-1 truncate text-subhead font-semibold text-label" title={item.title}>
                  {item.title}
                </p>
                <span className={`tag shrink-0 ${badgeClass}`}>
                  {badgeLabel}
                </span>
              </div>

              <div className="mt-1.5 flex items-baseline justify-between gap-3 text-footnote">
                <span className="min-w-0 whitespace-normal break-words text-label-2">
                  {isStuck ? (
                    <span className="text-warning">
                      {t("requests.stoppedAt", { progress: Math.round(progress) })}
                    </span>
                  ) : isImporting || isIdle ? (
                    sublineFallback
                  ) : (
                    [eta ? t("now.timeLeft", { time: eta }) : null, activeSpeed]
                      .filter(Boolean)
                      .join(" · ") || sublineFallback
                  )}
                </span>
                <span className={`shrink-0 font-semibold tabular-nums ${isStuck ? "text-warning" : isImporting ? "text-info" : "text-label"}`}>
                  {Math.round(progress)}%
                </span>
              </div>

              <ProgressBar
                className="mt-1.5"
                toneClass={isStuck ? "hub-progress-warn" : isImporting ? "hub-progress-info" : ""}
                value={progress}
                max={100}
                ariaLabel={`${item.title} ${Math.round(progress)}%`}
              />

              {stuckBlurb && (
                <p className="mt-2 text-footnote text-warning">{stuckBlurb}</p>
              )}

              {item.needs_owner && onEscalate && (
                <ChatActionButton
                  type="button"
                  disabled={disabled}
                  onClick={() =>
                    onEscalate(t("chat.widgets.downloadStuckPrompt", { title: item.title }))
                  }
                  aria-label={`${t("chat.widgets.notifyOwner", { owner: ownerName })} — ${item.title}`}
                  className="btn btn-sm btn-gray mt-2.5 gap-1.5"
                >
                  <SendIcon className="h-3.5 w-3.5 shrink-0" />
                  <span>{t("chat.widgets.notifyOwner", { owner: ownerName })}</span>
                </ChatActionButton>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function PlaybackWidget({ widget }: { widget: PlaybackData }) {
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

function SubtitlesStatusWidget({
  widget,
  onActionPrompt,
  disabled,
}: {
  widget: SubtitlesStatusData;
  onActionPrompt?: (prompt: string) => void;
  disabled: boolean;
}) {
  const { t, i18n } = useTranslation();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";
  const summaryNote = localizeSubtitleSummaryNote(
    widget.summary_note_code,
    widget.summary_note_params,
    widget.summary_note,
    t,
    lang,
  );

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex gap-3.5">
        <Poster src={widget.poster} alt={widget.title} iconClassName="h-5 w-5" />

        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-2 text-body font-semibold text-label" title={widget.title}>
            {widget.title}
          </h2>
          <p className="mt-0.5 text-subhead text-label-2">
            {[
              widget.year,
              widget.media_type === "movie" ? t("chat.widgets.movie") : t("chat.widgets.show"),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>

          <div className="mt-2 flex flex-wrap gap-1.5">
            {widget.available_count > 0 && (
              <span className="tag tag-green">
                {t("chat.widgets.subAvailable", { count: widget.available_count })}
              </span>
            )}
            {widget.requestable_count > 0 && (
              <span className="tag tag-amber">
                {t("chat.widgets.subMissing", { count: widget.requestable_count })}
              </span>
            )}
            {widget.in_progress_count > 0 && (
              <span className="tag tag-orange">
                {t("chat.widgets.subInProgress", { count: widget.in_progress_count })}
              </span>
            )}
            {widget.unavailable_count > 0 && (
              <span className="tag tag-gray">
                {t("chat.widgets.subUnavailable", { count: widget.unavailable_count })}
              </span>
            )}
          </div>
        </div>
      </div>

      {widget.seasons && widget.seasons.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-1.5">
          {widget.seasons.map((s) => {
            const have = s.with_greek ?? 0;
            const total = s.downloaded ?? 0;
            const complete = total > 0 && have >= total;
            return (
              <li key={s.season}>
                <span className={`tag ${complete ? "tag-green" : "tag-gray"} tabular-nums`}>
                  {t("chat.widgets.seasonSummary", { season: s.season, have, total })}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {summaryNote && (
        <p className="mt-2.5 text-footnote text-label-2">{summaryNote}</p>
      )}

      {widget.requestable_count > 0 && onActionPrompt && (
        <div className="mt-3 border-t border-sep pt-3">
          <ChatActionButton
            type="button"
            disabled={disabled}
            onClick={() =>
              onActionPrompt(t("chat.widgets.makeGreekSubtitlesPrompt", { title: widget.title }))
            }
            aria-label={`${t("chat.widgets.makeGreekSubtitles")} — ${widget.title}`}
            className="btn btn-sm btn-filled gap-1.5"
          >
            <SubtitlesIcon className="h-4 w-4 shrink-0" />
            <span>{t("chat.widgets.makeGreekSubtitles")}</span>
          </ChatActionButton>
        </div>
      )}
    </section>
  );
}

function formatAudioChannels(channels: number | null | undefined): string | null {
  if (!channels || channels <= 0) return null;
  if (channels === 8) return "7.1";
  if (channels === 6) return "5.1";
  if (channels === 2) return "2.0";
  if (channels === 1) return "1.0";
  return `${channels}ch`;
}

function MediaTracksWidget({
  widget,
  onActionPrompt,
  disabled,
}: {
  widget: MediaTracksData;
  onActionPrompt?: (prompt: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const audioTracks = widget.audio ?? [];
  const subtitleTracks = widget.subtitles ?? [];
  const video = widget.video;
  const seasonEpisode =
    widget.season != null && widget.episode != null
      ? `S${String(widget.season).padStart(2, "0")}E${String(widget.episode).padStart(2, "0")}`
      : widget.season != null
        ? t("subtitles.season", { season: widget.season })
        : null;

  const hasGreekSub = subtitleTracks.some((sub) => isGreekSubtitleTrack(sub));

  const bitrateMbps =
    video?.bitrate && video.bitrate > 0 ? `${(video.bitrate / 1000).toFixed(1)} Mbps` : null;

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex items-start gap-3">
        {widget.poster ? (
          <Poster
            src={widget.poster}
            alt={widget.title}
            className="h-16 w-11 rounded-lg"
            iconClassName="h-5 w-5"
          />
        ) : (
          <span className="icon-tile tile-blue h-10 w-10 rounded-[11px]">
            <SlidersIcon className="h-[18px] w-[18px]" />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-2 text-body font-semibold text-label" title={widget.title}>
            {widget.title}
          </h2>
          <p className="mt-0.5 text-subhead text-label-2">
            {[
              widget.year,
              widget.media_type === "movie"
                ? t("chat.widgets.movie")
                : widget.media_type
                  ? t("chat.widgets.show")
                  : null,
              seasonEpisode,
            ]
              .filter(Boolean)
              .join(" · ") || t("chat.widgets.mediaTracksTitle", { defaultValue: "Media tracks" })}
          </p>
          {video && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {video.resolution && (
                <span className="tag tag-blue font-mono">{video.resolution}</span>
              )}
              {video.codec && (
                <span className="tag tag-gray font-mono">{video.codec.toUpperCase()}</span>
              )}
              {video.dovi && <span className="tag tag-orange">Dolby Vision</span>}
              {video.hdr && !video.dovi && <span className="tag tag-amber">HDR</span>}
              {bitrateMbps && <span className="tag tag-gray tabular-nums">{bitrateMbps}</span>}
            </div>
          )}
        </div>
      </div>

      <div className="mt-3.5 space-y-3 rounded-[14px] bg-surface-2 p-3">
        <div>
          <p className="text-footnote font-semibold text-label-2">
            {t("chat.widgets.audioTracks", { defaultValue: "Audio" })}
          </p>
          {audioTracks.length > 0 ? (
            <ul className="mt-1.5 flex flex-wrap gap-1.5">
              {audioTracks.map((track, idx) => {
                const ch = formatAudioChannels(track.channels);
                const meta = [track.codec?.toUpperCase(), ch].filter(Boolean).join(" ");
                return (
                  <li key={`${track.language ?? "aud"}-${idx}`}>
                    <span className={`tag ${track.selected ? "tag-green" : "tag-gray"}`}>
                      <span>{localizeTrackLabel(track, "audio", t)}</span>
                      {meta && <span className="font-mono">{meta}</span>}
                      {track.selected && (
                        <span>
                          · {t("chat.widgets.selectedTrack", { defaultValue: "Active" })}
                        </span>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-1 text-footnote text-label-3">
              {t("chat.widgets.noAudioTracks", { defaultValue: "No audio tracks reported." })}
            </p>
          )}
        </div>

        <div className="border-t border-sep pt-2.5">
          <p className="text-footnote font-semibold text-label-2">
            {t("chat.widgets.subtitleTracks", { defaultValue: "Subtitles" })}
          </p>
          {subtitleTracks.length > 0 ? (
            <ul className="mt-1.5 flex flex-wrap gap-1.5">
              {subtitleTracks.map((track, idx) => {
                const details = [
                  track.codec?.toUpperCase(),
                  track.external
                    ? t("chat.widgets.externalTrack", { defaultValue: "External" })
                    : t("chat.widgets.embeddedTrack", { defaultValue: "Built-in" }),
                  track.forced ? t("chat.widgets.forcedTrack", { defaultValue: "Forced" }) : null,
                ]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <li key={`${track.language ?? "sub"}-${idx}`}>
                    <span className={`tag ${track.selected ? "tag-green" : "tag-gray"}`}>
                      <span>{localizeTrackLabel(track, "subtitle", t)}</span>
                      {details && <span>({details})</span>}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-1 text-footnote text-label-3">
              {t("chat.widgets.noSubtitleTracks", { defaultValue: "No subtitle tracks found." })}
            </p>
          )}
        </div>
      </div>

      {(widget.plex_url || (!hasGreekSub && onActionPrompt)) && (
        <div className="mt-3 flex flex-wrap gap-2 border-t border-sep pt-3">
          {widget.plex_url && (
            <a
              href={widget.plex_url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`${t("chat.widgets.watchOnPlex")} — ${widget.title}`}
              className="btn btn-sm btn-filled gap-1.5"
            >
              <PlayIcon className="h-3.5 w-3.5 fill-current" />
              <span>{t("chat.widgets.watchOnPlex")}</span>
              <ExternalLinkIcon className="h-3.5 w-3.5 opacity-80" />
            </a>
          )}
          {!hasGreekSub && onActionPrompt && (
            <ChatActionButton
              type="button"
              disabled={disabled}
              onClick={() =>
                onActionPrompt(t("chat.widgets.checkSubtitlesPrompt", { title: widget.title }))
              }
              aria-label={`${t("chat.widgets.checkSubtitles")} — ${widget.title}`}
              className="btn btn-sm btn-tinted gap-1.5"
            >
              <SubtitlesIcon className="h-4 w-4 shrink-0" />
              <span>{t("chat.widgets.checkSubtitles")}</span>
            </ChatActionButton>
          )}
        </div>
      )}
    </section>
  );
}

function WhatsNewWidget({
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
        <div className="flex items-center gap-2.5">
          <span className="icon-tile tile-orange">
            <SparklesIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-body font-semibold text-label">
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
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-subhead font-semibold text-label" title={title}>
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
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-subhead font-semibold text-label" title={title}>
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
                          <p className="truncate text-footnote text-label-2">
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

function PlaybackHistoryWidget({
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
        <div className="flex items-center gap-2.5">
          <span className="icon-tile tile-blue">
            <HistoryIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-body font-semibold text-label">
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
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <p className="min-w-0 flex-1 truncate text-subhead font-semibold text-label" title={item.title}>
                      {item.title}
                    </p>
                    <span className={`tag shrink-0 ${item.is_transcoding ? "tag-amber" : "tag-green"}`}>
                      {item.is_transcoding
                        ? t("chat.widgets.transcoding")
                        : t("chat.widgets.directPlay")}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-label-3">
                    {item.player && <span className="text-label-2">{item.player}</span>}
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
