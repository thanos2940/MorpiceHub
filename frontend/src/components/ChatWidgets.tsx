import { memo, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";

import {
  api,
  ApiError,
  NetworkError,
  RequestTimeoutError,
  type ChatWidget,
  type QuotaMeter,
  type StuckReason,
} from "../api";
import { useAppConfig } from "../appConfig";
import {
  getActiveDownloadSpeed,
  humanEtaLabel,
  isGreekSubtitleTrack,
  isIdleDownloadState,
} from "../utils/media";
import {
  mergeEscalationState,
  sliceWidgetItems,
  type ResolvedEscalationState,
} from "../utils/chatWidgets";
import {
  localizePlaybackState,
  localizeSubtitleSummaryNote,
  localizeWhatsNewPartial,
  resolvePlaybackReasons,
} from "../utils/widgetI18n";
import {
  filterDegradedForMaintenance,
  localizeDownloadState,
  localizeTrackLabel,
} from "../utils/statusMappers";
import { useStuckCopy } from "./StuckNotice";
import {
  AlertIcon,
  BellIcon,
  BookmarkIcon,
  CheckIcon,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  DiscordIcon,
  SendIcon,
  DownloadIcon,
  ExternalLinkIcon,
  HistoryIcon,
  LightbulbIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  ServerIcon,
  ShieldIcon,
  SlidersIcon,
  SparklesIcon,
  Spinner,
  SubtitlesIcon,
  TrashIcon,
  TvIcon,
  UserIcon,
  WrenchIcon,
  XIcon,
} from "./Icons";
import { Poster } from "./Poster";
import { QuotaMeterRow } from "./QuotaMeterRow";

type MediaStatusData = Extract<ChatWidget, { kind: "media_status" }>;
type QuotaWatchlistData = Extract<ChatWidget, { kind: "quota_watchlist" }>;
type DownloadsData = Extract<ChatWidget, { kind: "downloads" }>;
type PlaybackData = Extract<ChatWidget, { kind: "playback" }>;
type SubtitlesStatusData = Extract<ChatWidget, { kind: "subtitles_status" }>;
type MediaTracksData = Extract<ChatWidget, { kind: "media_tracks" }>;
type AdminSessionsData = Extract<ChatWidget, { kind: "admin_sessions" }>;
type AdminHealthData = Extract<ChatWidget, { kind: "admin_health" }>;
type AdminApprovalsData = Extract<ChatWidget, { kind: "admin_approvals" }>;
type WhatsNewData = Extract<ChatWidget, { kind: "whats_new" }>;
type PlaybackHistoryData = Extract<ChatWidget, { kind: "playback_history" }>;
type AdminEscalationsData = Extract<ChatWidget, { kind: "admin_escalations" }>;
type AdminQuotasData = Extract<ChatWidget, { kind: "admin_quotas" }>;

export { isGreekSubtitleTrack };

export const ChatWidgets = memo(function ChatWidgets({
  widgets,
  onActionPrompt,
  onEscalate,
  resolvedApprovalIds,
  resolvedEscalations,
  disabled = false,
}: {
  widgets?: ChatWidget[];
  onActionPrompt?: (prompt: string) => void;
  onEscalate?: (summary: string) => void;
  resolvedApprovalIds?: ReadonlySet<string>;
  resolvedEscalations?: ReadonlyMap<string, ResolvedEscalationState>;
  disabled?: boolean;
}) {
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
                disabled={disabled}
              />
            );
          case "quota_watchlist":
            return <QuotaWatchlistWidget key={key} widget={widget} disabled={disabled} />;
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
          case "admin_sessions":
            return (
              <AdminSessionsWidget
                key={key}
                widget={widget}
                onActionPrompt={onActionPrompt}
                disabled={disabled}
              />
            );
          case "admin_health":
            return <AdminHealthWidget key={key} widget={widget} />;
          case "admin_approvals":
            return (
              <AdminApprovalsWidget
                key={key}
                widget={widget}
                onActionPrompt={onActionPrompt}
                resolvedApprovalIds={resolvedApprovalIds}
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
          case "admin_escalations":
            return (
              <AdminEscalationsWidget
                key={key}
                widget={widget}
                onActionPrompt={onActionPrompt}
                resolvedEscalations={resolvedEscalations}
                disabled={disabled}
              />
            );
          case "admin_quotas":
            return <AdminQuotasWidget key={key} widget={widget} />;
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
  disabled,
}: {
  widget: MediaStatusData;
  onActionPrompt?: (prompt: string) => void;
  onEscalate?: (summary: string) => void;
  disabled: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { owner_name: ownerName, discord_configured: discordConfigured } = useAppConfig();
  const getStuckCopy = useStuckCopy();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";

  const dl = widget.downloading;
  const isDownloading = Boolean(dl);
  const canWatch = Boolean(widget.on_server && widget.plex_url);
  const canCheckSubs = Boolean(widget.on_server && onActionPrompt);
  const canRequest = Boolean(
    !widget.on_server && !widget.in_library && !widget.held_by_limit && onActionPrompt,
  );
  const canSearchAgain = Boolean(
    widget.in_library && !widget.on_server && !dl && onActionPrompt,
  );
  const hasActions = canWatch || canCheckSubs || canRequest || canSearchAgain;

  const eta = dl?.eta ? humanEtaLabel(dl.eta, lang) : null;
  const dlStateLabel = dl ? localizeDownloadState(dl.status, t) : "";
  const isImportingDl = Boolean(
    dl &&
      !dl.stuck &&
      ["importing", "importpending"].includes(String(dl.status || "").trim().toLowerCase()),
  );
  const stuckBlurb =
    dl && (dl.stuck || dl.stuck_reason || dl.stuck_explanation)
      ? getStuckCopy(dl.stuck_reason as StuckReason | null | undefined, dl.stuck_explanation).blurb
      : null;
  const pct = dl ? Math.max(0, Math.min(100, Number(dl.progress_percent || 0))) : 0;
  const isIdleDl = Boolean(
    dl &&
      !isImportingDl &&
      isIdleDownloadState({
        progress: dl.progress_percent,
        speed: dl.speed,
        stuck: dl.stuck,
      }),
  );
  const activeSpeed = dl ? getActiveDownloadSpeed(dl.speed) : null;

  let statusTagClass = "tag-gray";
  let statusLabel = t("chat.widgets.statusNotOnServer");
  if (dl) {
    if (dl.stuck) {
      statusTagClass = "tag-amber";
      statusLabel = t("chat.widgets.stuckLabel");
    } else if (isImportingDl) {
      statusTagClass = "tag-blue";
      statusLabel = t("status.stateImporting");
    } else if (isIdleDl) {
      statusTagClass = "tag-gray";
      statusLabel = t("requests.waitingToStart");
    } else {
      statusTagClass = "tag-orange";
      statusLabel = t("chat.widgets.statusDownloading");
    }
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
              {isDownloading && !dl?.stuck && !isIdleDl && !isImportingDl && (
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
            <span className="min-w-0 truncate text-label-2">
              {isImportingDl
                ? t("requests.importingToLibrary")
                : isIdleDl
                  ? t("requests.waitingForDownload")
                  : eta
                    ? t("now.timeLeft", { time: eta })
                    : dlStateLabel}
              {!isImportingDl && activeSpeed && (
                <span className="tabular-nums text-label-3"> · {activeSpeed}</span>
              )}
            </span>
            <span className={`shrink-0 font-semibold tabular-nums ${isImportingDl ? "text-info" : "text-label"}`}>
              {isImportingDl ? 100 : Math.round(pct)}%
            </span>
          </div>
          <progress
            className={`hub-progress mt-1.5 ${
              dl.stuck ? "hub-progress-warn" : isImportingDl ? "hub-progress-info" : ""
            }`}
            value={isImportingDl ? 100 : pct}
            max={100}
            aria-label={t("chat.widgets.progressLabel", { title: widget.title })}
          />
          {stuckBlurb && (
            <p className="mt-2 text-footnote text-warning">{stuckBlurb}</p>
          )}
          {dl.needs_owner && onEscalate && (
            <button
              type="button"
              disabled={disabled}
              onClick={() =>
                onEscalate(t("chat.widgets.downloadStuckPrompt", { title: widget.title }))
              }
              aria-label={`${t("chat.widgets.notifyOwner", { owner: ownerName })} — ${widget.title}`}
              className="btn btn-sm btn-gray mt-2.5 gap-1.5"
            >
              {discordConfigured ? (
                <DiscordIcon className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <SendIcon className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>{t("chat.widgets.notifyOwner", { owner: ownerName })}</span>
            </button>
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
            <button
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
            </button>
          )}
          {canRequest && (
            <button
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
            </button>
          )}
          {canSearchAgain && (
            <button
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
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function QuotaWatchlistWidget({
  widget,
  disabled,
}: {
  widget: QuotaWatchlistData;
  disabled: boolean;
}) {
  const { t, i18n } = useTranslation();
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
      if (err instanceof ApiError && err.errorCode) {
        msg = t(`requests.errors.${err.errorCode}`, { defaultValue: msg });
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
            const normalizedStatus = (item.status || "").trim().toLowerCase();
            const isHeldStatus =
              normalizedStatus === "pending_approval" ||
              normalizedStatus === "held" ||
              normalizedStatus === "quota_exceeded" ||
              normalizedStatus === "watchlist_cap";
            const isStuckStatus = normalizedStatus === "stuck";
            const resolvedStatus =
              !isHeldStatus &&
              !isStuckStatus &&
              (item.on_server || normalizedStatus === "completed")
                ? "available"
                : normalizedStatus || "watchlisted";
            const statusTone =
              isHeldStatus || isStuckStatus
                ? "tag-amber"
                : resolvedStatus === "available"
                  ? "tag-green"
                  : resolvedStatus === "downloading"
                    ? "tag-orange"
                    : "tag-gray";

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
                          <span className={`tag tag-wrap ${statusTone}`}>
                            {t(`chat.widgets.itemStatus.${resolvedStatus}`, {
                              defaultValue: t("chat.widgets.itemStatus.watchlisted"),
                            })}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {!isRemoved && (item.on_server && item.plex_url || item.rating_key) && (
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
                      {item.rating_key && (
                        <button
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
                        </button>
                      )}
                    </div>
                  )}
                </div>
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
  const { owner_name: ownerName, discord_configured: discordConfigured } = useAppConfig();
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
          const pct = Math.max(0, Math.min(100, Number(item.progress_percent || 0)));
          const eta = item.eta ? humanEtaLabel(item.eta, lang) : null;
          const activeSpeed = getActiveDownloadSpeed(item.speed);
          const stateLabel = localizeDownloadState(item.state, t);
          const isImporting =
            !item.stuck &&
            ["importing", "importpending"].includes(String(item.state || "").trim().toLowerCase());
          const isIdle =
            !isImporting &&
            isIdleDownloadState({
              progress: item.progress_percent,
              speed: item.speed,
              stuck: item.stuck,
            });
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
                <span
                  className={`tag shrink-0 ${
                    item.stuck
                      ? "tag-amber"
                      : isImporting
                        ? "tag-blue"
                        : isIdle
                          ? "tag-gray"
                          : "tag-orange"
                  }`}
                >
                  {item.stuck ? t("chat.widgets.stuckLabel") : stateLabel}
                </span>
              </div>

              <div className="mt-1.5 flex items-baseline justify-between gap-3 text-footnote">
                <span className="min-w-0 truncate text-label-2">
                  {isImporting
                    ? t("requests.importingToLibrary")
                    : [eta ? t("now.timeLeft", { time: eta }) : null, activeSpeed]
                        .filter(Boolean)
                        .join(" · ") || stateLabel}
                </span>
                <span className={`shrink-0 font-semibold tabular-nums ${isImporting ? "text-info" : "text-label"}`}>
                  {Math.round(pct)}%
                </span>
              </div>

              <progress
                className={`hub-progress mt-1.5 ${
                  item.stuck ? "hub-progress-warn" : isImporting ? "hub-progress-info" : ""
                }`}
                value={pct}
                max={100}
                aria-label={`${item.title} ${Math.round(pct)}%`}
              />

              {stuckBlurb && (
                <p className="mt-2 text-footnote text-warning">{stuckBlurb}</p>
              )}

              {item.needs_owner && onEscalate && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() =>
                    onEscalate(t("chat.widgets.downloadStuckPrompt", { title: item.title }))
                  }
                  aria-label={`${t("chat.widgets.notifyOwner", { owner: ownerName })} — ${item.title}`}
                  className="btn btn-sm btn-gray mt-2.5 gap-1.5"
                >
                  {discordConfigured ? (
                    <DiscordIcon className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <SendIcon className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>{t("chat.widgets.notifyOwner", { owner: ownerName })}</span>
                </button>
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
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className={`icon-tile ${tileTone}`}>
            <TvIcon className="h-[18px] w-[18px]" />
          </span>
          <div className="min-w-0">
            <h2 className="truncate text-body font-semibold text-label" title={widget.title}>
              {widget.title}
            </h2>
            <p className="mt-0.5 text-footnote text-label-2">
              {[widget.player, stateLabel].filter(Boolean).join(" · ")}
            </p>
          </div>
        </div>

        <span className={`tag shrink-0 ${pillTone}`}>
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
        <Link
          to={`/guides/${widget.guide_id}`}
          aria-label={`${t("chat.widgets.openGuide")} — ${widget.title}`}
          className="btn btn-sm btn-tinted mt-3 inline-flex gap-1.5"
        >
          <span>{t("chat.widgets.openGuide")}</span>
          <ChevronRight className="h-3.5 w-3.5" />
        </Link>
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
          <button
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
          </button>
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
            <button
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
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function AdminSessionsWidget({
  widget,
  onActionPrompt,
  disabled,
}: {
  widget: AdminSessionsData;
  onActionPrompt?: (prompt: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const sessions = widget.sessions ?? [];
  const load = widget.server_load;

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="icon-tile tile-blue">
            <TvIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-body font-semibold text-label">
            {widget.title || t("chat.widgets.adminSessionsTitle", { defaultValue: "Live server streams" })}
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="tag tag-gray tabular-nums">
            {t("chat.widgets.streamCount", {
              count: sessions.length,
              defaultValue: `${sessions.length} stream(s)`,
            })}
          </span>
          {load && load.transcode_count > 0 && (
            <span className="tag tag-amber tabular-nums">
              {t("chat.widgets.transcodingCount", {
                count: load.transcode_count,
                defaultValue: `${load.transcode_count} transcoding`,
              })}
            </span>
          )}
          {load && load.total_bandwidth_mbps > 0 && (
            <span className="tag tag-gray font-mono tabular-nums">
              {load.total_bandwidth_mbps} Mbps
            </span>
          )}
        </div>
      </div>

      {sessions.length === 0 ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.noActiveStreams", { defaultValue: "No one is watching right now." })}
        </p>
      ) : (
        <ul className="mt-3 space-y-2.5">
          {sessions.map((session, idx) => {
            const diag = session.diagnosis;
            const pct = Math.max(0, Math.min(100, Number(session.progress_percent || 0)));
            const resLine =
              session.source_resolution && session.stream_resolution && diag?.is_transcoding
                ? `${session.source_resolution} → ${session.stream_resolution}`
                : session.stream_resolution || session.source_resolution || null;
            const bwMbps =
              session.bandwidth_kbps > 0
                ? `${(session.bandwidth_kbps / 1000).toFixed(1)} Mbps`
                : null;
            const userName = session.user || t("chat.widgets.unknownUser", { defaultValue: "User" });
            const streamTitle = session.title || "Plex";
            const pillTone =
              diag?.severity === "problem"
                ? "tag-red"
                : diag?.is_transcoding
                  ? "tag-amber"
                  : "tag-green";
            const stateLabel = localizePlaybackState(session.state, t);
            const displayReasons = resolvePlaybackReasons(diag?.reason_codes, diag?.reasons, t);

            return (
              <li
                key={session.session_key || `${userName}-${idx}`}
                className="rounded-[14px] bg-surface-2 p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-subhead font-semibold text-label" title={streamTitle}>
                      {userName} · {streamTitle}
                    </p>
                    <p className="mt-0.5 truncate text-footnote text-label-2">
                      {[session.player || session.product, stateLabel, bwMbps]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  <span className={`tag shrink-0 ${pillTone}`}>
                    {diag?.is_transcoding
                      ? t("chat.widgets.transcoding")
                      : t("chat.widgets.directPlay")}
                  </span>
                </div>

                <div className="mt-2 flex items-center gap-2.5">
                  <progress
                    className={`hub-progress flex-1 ${diag?.severity === "problem" ? "hub-progress-danger" : diag?.is_transcoding ? "hub-progress-warn" : "hub-progress-ok"}`}
                    value={pct}
                    max={100}
                    aria-label={`${userName} — ${streamTitle} (${Math.round(pct)}%)`}
                  />
                  <span className="shrink-0 text-footnote font-semibold tabular-nums text-label-2">
                    {Math.round(pct)}%
                  </span>
                </div>

                {(resLine || diag?.transcode_speed != null) && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-footnote text-label-2">
                    {resLine && <span className="tag tag-gray font-mono">{resLine}</span>}
                    {diag?.transcode_speed != null && (
                      <span className="tabular-nums">
                        {t("chat.widgets.speedLabel", { speed: diag.transcode_speed })}
                      </span>
                    )}
                  </div>
                )}

                {displayReasons.length > 0 && (
                  <ul className="mt-2 list-disc space-y-0.5 pl-4 text-footnote text-label-2">
                    {displayReasons.map((r, rIdx) => (
                      <li key={`${r}-${rIdx}`}>{r}</li>
                    ))}
                  </ul>
                )}

                {onActionPrompt && (
                  <div className="mt-2.5 flex justify-end">
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() =>
                        onActionPrompt(
                          t("chat.widgets.askAboutStreamPrompt", {
                            user: userName,
                            title: streamTitle,
                            defaultValue: `Diagnose the active stream for ${userName} watching ${streamTitle}.`,
                          }),
                        )
                      }
                      aria-label={`${t("chat.widgets.askAboutStream", { defaultValue: "Diagnose stream" })} — ${userName} (${streamTitle})`}
                      className="btn btn-sm btn-tinted"
                    >
                      {t("chat.widgets.askAboutStream", { defaultValue: "Diagnose stream" })}
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function AdminHealthWidget({ widget }: { widget: AdminHealthData }) {
  const { t } = useTranslation();
  const services = Object.entries(widget.services ?? {});
  const disks = widget.disks ?? [];
  const radarrWarnings = widget.arr_health?.radarr ?? [];
  const sonarrWarnings = widget.arr_health?.sonarr ?? [];
  const counts = widget.counts;
  const degradedMap = filterDegradedForMaintenance(
    {
      ...(widget.arr_health?.degraded ?? {}),
      ...(widget.degraded ?? {}),
    },
    widget.services,
  );
  const degradedKeys = Object.keys(degradedMap);
  const degradedNames = degradedKeys
    .map((k) => (k.toLowerCase() === "qbittorrent" ? "qBittorrent" : k.charAt(0).toUpperCase() + k.slice(1)))
    .join(", ");

  const configuredServices = services.filter(([, info]) => info.configured);
  const maintenanceServices = configuredServices.filter(([, info]) => Boolean(info.maintenance));
  const unreachableServices = configuredServices.filter(([, info]) => !info.maintenance && !info.reachable);
  const hasLowDisk = disks.some((disk) => Boolean(disk.low));
  const hasDegraded = degradedKeys.length > 0;
  const hasAlerts = radarrWarnings.length > 0 || sonarrWarnings.length > 0;
  const headerTileTone =
    unreachableServices.length > 0 || hasLowDisk
      ? "tile-red"
      : hasAlerts || hasDegraded || maintenanceServices.length > 0
        ? "tile-amber"
        : "tile-green";

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className={`icon-tile ${headerTileTone}`}>
            <ServerIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-body font-semibold text-label">
            {widget.title || t("chat.widgets.adminHealthTitle", { defaultValue: "Server health" })}
          </h2>
        </div>
        {counts && (
          <div className="flex flex-wrap gap-1.5">
            {(counts.open_escalations ?? 0) > 0 && (
              <span className="tag tag-amber tabular-nums">
                {t("chat.widgets.openEscalationsCount", {
                  count: counts.open_escalations ?? 0,
                  defaultValue: `${counts.open_escalations} open report(s)`,
                })}
              </span>
            )}
            {(counts.pending_approvals ?? 0) > 0 && (
              <span className="tag tag-orange tabular-nums">
                {t("chat.widgets.pendingApprovalsCount", {
                  count: counts.pending_approvals ?? 0,
                  defaultValue: `${counts.pending_approvals} pending approval(s)`,
                })}
              </span>
            )}
            {(counts.stuck_downloads ?? 0) > 0 && (
              <span className="tag tag-red tabular-nums">
                {t("chat.widgets.stuckDownloadsCount", {
                  count: counts.stuck_downloads ?? 0,
                  defaultValue: `${counts.stuck_downloads} stuck download(s)`,
                })}
              </span>
            )}
          </div>
        )}
      </div>

      {services.length > 0 && (
        <div className="mt-3.5">
          <p className="text-footnote font-semibold text-label-2">
            {t("chat.widgets.servicesLabel", { defaultValue: "Services" })}
          </p>
          <ul className="mt-1.5 flex flex-wrap gap-1.5">
            {services.map(([name, info]) => {
              const tone = !info.configured
                ? "tag-gray"
                : info.maintenance
                  ? "tag-amber"
                  : info.reachable
                    ? "tag-green"
                    : "tag-red";
              const label = !info.configured
                ? t("chat.widgets.serviceUnconfigured", { defaultValue: "Not configured" })
                : info.maintenance
                  ? t("chat.widgets.serviceMaintenance", { defaultValue: "Maintenance" })
                  : info.reachable
                    ? t("chat.widgets.serviceOnline", { defaultValue: "Online" })
                    : t("chat.widgets.serviceOffline", { defaultValue: "Unreachable" });
              return (
                <li key={name}>
                  <span className={`tag ${tone}`}>
                    <span className="capitalize">{name}</span>
                    <span className="font-normal">· {label}</span>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {disks.length > 0 && (
        <div className="mt-3.5 space-y-2.5 rounded-[14px] bg-surface-2 p-3">
          <p className="text-footnote font-semibold text-label-2">
            {t("chat.widgets.disksLabel", { defaultValue: "Storage" })}
          </p>
          {disks.map((disk) => {
            const total = Math.max(disk.total_gb || 0, 1);
            const used = Math.min(Math.max(disk.used_gb || 0, 0), total);
            const pct = Math.round((used / total) * 100);
            return (
              <div key={disk.path} className="space-y-1">
                <div className="flex items-baseline justify-between gap-2 text-footnote">
                  <span className="min-w-0 truncate font-mono font-semibold text-label" title={disk.path}>
                    {disk.path}
                  </span>
                  <span className={`shrink-0 tabular-nums ${disk.low ? "text-danger" : "text-label-2"}`}>
                    {t("chat.widgets.diskFreeOfTotal", {
                      free: disk.free_gb,
                      total: disk.total_gb,
                      defaultValue: `${disk.free_gb} GB free of ${disk.total_gb} GB`,
                    })}{" "}
                    ({pct}%)
                  </span>
                </div>
                <progress
                  className={`hub-progress ${disk.low ? "hub-progress-danger" : pct >= 85 ? "hub-progress-warn" : "hub-progress-ok"}`}
                  value={used}
                  max={total}
                  aria-label={t("chat.widgets.diskUsageLabel", {
                    path: disk.path,
                    defaultValue: `Disk usage for ${disk.path}`,
                  })}
                />
              </div>
            );
          })}
        </div>
      )}

      {hasDegraded && (
        <div
          role="alert"
          className="mt-3.5 rounded-[14px] bg-warning/[0.12] p-3 text-footnote font-medium text-warning ring-1 ring-inset ring-warning/25"
        >
          {t("admin.degradedBannerTitle", { services: degradedNames })}
        </div>
      )}

      {hasAlerts ? (
        <div className="mt-3.5 space-y-1.5 rounded-[14px] bg-warning/[0.12] p-3 ring-1 ring-inset ring-warning/25">
          <p className="text-footnote font-semibold text-warning">
            {t("chat.widgets.arrHealthLabel", { defaultValue: "Radarr & Sonarr alerts" })}
          </p>
          <ul className="space-y-1 text-footnote text-label-2">
            {radarrWarnings.map((item, idx) => (
              <li key={`rad-${idx}`}>
                <span className="font-semibold text-label">Radarr:</span> {item.message}
              </li>
            ))}
            {sonarrWarnings.map((item, idx) => (
              <li key={`son-${idx}`}>
                <span className="font-semibold text-label">Sonarr:</span> {item.message}
              </li>
            ))}
          </ul>
        </div>
      ) : !hasDegraded ? (
        unreachableServices.length > 0 ? (
          <p className="mt-3 text-footnote text-danger">
            {t("chat.widgets.servicesUnreachableCount", {
              count: unreachableServices.length,
              defaultValue:
                unreachableServices.length === 1
                  ? "{{count}} configured service is unreachable."
                  : "{{count}} configured services are unreachable.",
            })}
          </p>
        ) : maintenanceServices.length > 0 ? (
          <p className="mt-3 text-footnote text-warning">
            {t("chat.widgets.servicesMaintenanceCount", {
              count: maintenanceServices.length,
              defaultValue:
                maintenanceServices.length === 1
                  ? "{{count}} service is in maintenance."
                  : "{{count}} services are in maintenance.",
            })}
          </p>
        ) : configuredServices.length > 0 && !hasLowDisk ? (
          <p className="mt-3 text-footnote text-positive">
            {t("chat.widgets.allServicesHealthy", {
              defaultValue: "All configured services are reachable.",
            })}
          </p>
        ) : null
      ) : null}
    </section>
  );
}

function AdminApprovalsWidget({
  widget,
  onActionPrompt,
  resolvedApprovalIds,
  disabled,
}: {
  widget: AdminApprovalsData;
  onActionPrompt?: (prompt: string) => void;
  resolvedApprovalIds?: ReadonlySet<string>;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const items = widget.items ?? [];
  const [announcement, setAnnouncement] = useState("");

  const handleDecision = (
    item: AdminApprovalsData["items"][number],
    decision: "approve" | "reject",
  ) => {
    if (!onActionPrompt) return;
    const promptKey =
      decision === "approve" ? "chat.widgets.approvePrompt" : "chat.widgets.rejectPrompt";
    const actionLabel =
      decision === "approve"
        ? t("chat.widgets.approve", { defaultValue: "Approve" })
        : t("chat.widgets.reject", { defaultValue: "Reject" });
    setAnnouncement(
      t("chat.widgets.approvalActionSent", {
        action: actionLabel,
        title: item.title,
        defaultValue: `Prepared ${actionLabel} for ${item.title}.`,
      }),
    );
    onActionPrompt(
      t(promptKey, {
        id: item.id,
        title: item.title,
        defaultValue:
          decision === "approve"
            ? `Approve Pulsarr request ${item.id} for "${item.title}".`
            : `Reject Pulsarr request ${item.id} for "${item.title}".`,
      }),
    );
  };

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="icon-tile tile-amber">
            <ShieldIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-body font-semibold text-label">
            {widget.title ||
              t("chat.widgets.adminApprovalsTitle", { defaultValue: "Pending approvals" })}
          </h2>
        </div>
        <span className="tag tag-amber tabular-nums">{items.length}</span>
      </div>

      <p
        role="status"
        aria-live="polite"
        className={announcement ? "mt-2.5 text-footnote text-positive" : "sr-only"}
      >
        {announcement}
      </p>

      {items.length === 0 ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.noPendingApprovals", {
            defaultValue: "No pending approvals right now.",
          })}
        </p>
      ) : (
        <ul className="group-list mt-3 bg-surface-2">
          {items.map((item, idx) => {
            const itemKey = item.id || `${item.title}-${idx}`;
            const requester = item.username || item.requester;
            const isResolved = Boolean(
              item.id != null && resolvedApprovalIds?.has(String(item.id)),
            );
            const approveText = t("chat.widgets.approve", { defaultValue: "Approve" });
            const rejectText = t("chat.widgets.reject", { defaultValue: "Reject" });

            return (
              <li key={itemKey} className="px-3.5 py-3">
                <div className="flex items-start gap-3">
                  <Poster
                    src={item.thumb}
                    alt={item.title}
                    className="h-14 w-10 rounded-md"
                    iconClassName="h-5 w-5"
                  />

                  <div className="min-w-0 flex-1">
                    <p className="truncate text-subhead font-semibold text-label" title={item.title}>
                      {item.title}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className="tag tag-gray">
                        {item.media_type === "movie"
                          ? t("chat.widgets.movie")
                          : t("chat.widgets.show")}
                      </span>
                      {requester && <span className="text-footnote text-label-2">{requester}</span>}
                      {item.reason && <span className="tag tag-amber">{item.reason}</span>}
                      {isResolved && (
                        <span className="tag tag-green">
                          {t("chat.widgets.approvalResolved", { defaultValue: "Handled" })}
                        </span>
                      )}
                    </div>
                    {item.notes && (
                      <p className="mt-1 text-footnote text-label-3">{item.notes}</p>
                    )}
                  </div>
                </div>

                {onActionPrompt && (
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={disabled || isResolved}
                      onClick={() => handleDecision(item, "approve")}
                      aria-label={`${approveText} — ${item.title}`}
                      className="btn min-h-[44px] btn-filled gap-1.5 px-3.5 text-footnote"
                    >
                      <CheckIcon className="h-3.5 w-3.5 [stroke-width:2.5]" />
                      <span>{approveText}</span>
                    </button>
                    <button
                      type="button"
                      disabled={disabled || isResolved}
                      onClick={() => handleDecision(item, "reject")}
                      aria-label={`${rejectText} — ${item.title}`}
                      className="btn min-h-[44px] btn-destructive-tinted gap-1.5 px-3.5 text-footnote"
                    >
                      <XIcon className="h-3.5 w-3.5" />
                      <span>{rejectText}</span>
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function formatShortDate(raw: string | null | undefined, lang: "el" | "en"): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleDateString(lang === "el" ? "el-GR" : "en-US", {
    month: "short",
    day: "numeric",
  });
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
              <p className="text-caption1 font-medium uppercase tracking-[0.04em] text-label-3">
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
                            <span className="text-caption1 text-label-3">{addedText}</span>
                          )}
                        </div>
                      </div>
                      {onActionPrompt && (
                        <button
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
                        </button>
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
              <p className="text-caption1 font-medium uppercase tracking-[0.04em] text-label-3">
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
                          {item.has_file && (
                            <span className="tag tag-green">
                              {t("chat.widgets.releaseReady", { defaultValue: "Ready" })}
                            </span>
                          )}
                          {dateText && (
                            <span className="text-caption1 text-label-3">{dateText}</span>
                          )}
                        </div>
                      </div>
                      {onActionPrompt && (
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() =>
                            onActionPrompt(
                              item.has_file
                                ? t("chat.widgets.checkItemPrompt", {
                                    title,
                                    defaultValue: `Check status and Greek subtitles for ${title}`,
                                  })
                                : t("chat.widgets.requestPrompt", {
                                    title,
                                    defaultValue: `Request ${title}`,
                                  }),
                            )
                          }
                          aria-label={`${
                            item.has_file
                              ? t("chat.widgets.checkItem", { defaultValue: "Check" })
                              : t("chat.widgets.requestTitle", { defaultValue: "Request" })
                          } — ${title}`}
                          className={`btn min-h-[44px] shrink-0 gap-1.5 px-3 text-footnote ${
                            item.has_file ? "btn-tinted" : "btn-filled"
                          }`}
                        >
                          {item.has_file ? (
                            <>
                              <SearchIcon className="h-3.5 w-3.5" />
                              <span>{t("chat.widgets.checkItem", { defaultValue: "Check" })}</span>
                            </>
                          ) : (
                            <>
                              <PlusIcon className="h-3.5 w-3.5" />
                              <span>{t("chat.widgets.requestTitle", { defaultValue: "Request" })}</span>
                            </>
                          )}
                        </button>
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
                <Link
                  to={`/guides/${checkup.guide_id}`}
                  className="btn mt-2 inline-flex min-h-[44px] gap-1 bg-warning/15 px-3 text-footnote text-warning hover:bg-warning/[0.18] active:bg-warning/20"
                >
                  <span>{t("chat.widgets.openGuide", { defaultValue: "View fix guide" })}</span>
                  <ChevronRight className="h-3.5 w-3.5" />
                </Link>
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
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption1 text-label-3">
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
          <button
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
          </button>
        </div>
      )}
    </section>
  );
}

function AdminEscalationsWidget({
  widget,
  onActionPrompt,
  resolvedEscalations,
  disabled,
}: {
  widget: AdminEscalationsData;
  onActionPrompt?: (prompt: string) => void;
  resolvedEscalations?: ReadonlyMap<string, ResolvedEscalationState>;
  disabled: boolean;
}) {
  const { t, i18n } = useTranslation();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";
  const items = widget.items ?? [];

  const statusTagClass = (status: string) => {
    const s = status.toLowerCase();
    if (s === "resolved") return "tag-green";
    if (s === "acknowledged") return "tag-blue";
    return "tag-amber";
  };

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="icon-tile tile-violet">
            <BellIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-body font-semibold text-label">
            {widget.title ||
              t("chat.widgets.adminEscalationsTitle", { defaultValue: "User escalations" })}
          </h2>
        </div>
        <span className="tag bg-violet/[0.16] text-violet tabular-nums">{items.length}</span>
      </div>

      {items.length === 0 ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.noEscalations", { defaultValue: "No user escalations found." })}
        </p>
      ) : (
        <ul className="group-list mt-3 bg-surface-2">
          {items.map((item) => {
            const { status: effectiveStatus, adminReply, isResolved } = mergeEscalationState(
              item,
              resolvedEscalations,
            );
            const createdText = formatShortDate(item.created_at, lang);
            const statusLabel = t(`chat.widgets.escalationStatus.${effectiveStatus.toLowerCase()}`, {
              defaultValue: effectiveStatus,
            });
            return (
              <li key={item.id} className="px-3.5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="font-mono text-caption1 text-label-3">#{item.id}</span>
                    <span className="truncate text-subhead font-semibold text-label">
                      {item.user}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {createdText && <span className="text-caption1 text-label-3">{createdText}</span>}
                    <span className={`tag ${statusTagClass(effectiveStatus)}`}>{statusLabel}</span>
                  </div>
                </div>

                <p className="mt-1.5 text-footnote text-label-2">{item.summary}</p>

                {adminReply && (
                  <p className="mt-1.5 rounded-lg bg-fill px-2.5 py-1.5 text-caption1 text-label-2">
                    {adminReply}
                  </p>
                )}

                {onActionPrompt && !isResolved && (
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() =>
                        onActionPrompt(
                          t("chat.widgets.replyEscalationPrompt", {
                            id: item.id,
                            user: item.user,
                            defaultValue: `Draft a reply to escalation #${item.id} from ${item.user}.`,
                          }),
                        )
                      }
                      className="btn min-h-[44px] btn-tinted gap-1.5 px-3.5 text-footnote"
                    >
                      <span>{t("chat.widgets.replyEscalation", { defaultValue: "Reply" })}</span>
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() =>
                        onActionPrompt(
                          t("chat.widgets.resolveEscalationPrompt", {
                            id: item.id,
                            user: item.user,
                            defaultValue: `Resolve escalation #${item.id} from ${item.user} and notify them.`,
                          }),
                        )
                      }
                      className="btn min-h-[44px] btn-filled gap-1.5 px-3.5 text-footnote"
                    >
                      <CheckIcon className="h-3.5 w-3.5 [stroke-width:2.5]" />
                      <span>{t("chat.widgets.resolveEscalation", { defaultValue: "Resolve" })}</span>
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function AdminQuotasWidget({ widget }: { widget: AdminQuotasData }) {
  const { t, i18n } = useTranslation();
  const lang = (i18n.language === "el" ? "el" : "en") as "el" | "en";
  const users = widget.users ?? [];

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="icon-tile tile-blue">
            <UserIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="text-body font-semibold text-label">
            {widget.title ||
              t("chat.widgets.adminQuotasTitle", { defaultValue: "User request quotas" })}
          </h2>
        </div>
        <span className="tag tag-blue tabular-nums">{users.length}</span>
      </div>

      {!widget.configured ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.quotasNotConfigured", {
            defaultValue: "Pulsarr is not configured on this server.",
          })}
        </p>
      ) : users.length === 0 ? (
        <p className="mt-3 text-footnote text-label-3">
          {t("chat.widgets.noQuotaUsers", { defaultValue: "No users found." })}
        </p>
      ) : (
        <ul className="group-list mt-3 bg-surface-2">
          {users.map((entry, idx) => {
            const movieMeter = entry.quota?.movie ?? null;
            const showMeter = entry.quota?.show ?? null;
            const heldMovies = Number(entry.pending_held?.movie ?? movieMeter?.pending_held ?? 0);
            const heldShows = Number(entry.pending_held?.show ?? showMeter?.pending_held ?? 0);
            const totalHeld = heldMovies + heldShows;
            const hasMeters = Boolean(movieMeter || showMeter);

            return (
              <li key={entry.user_id ?? `${entry.username}-${idx}`} className="px-3.5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="truncate text-subhead font-semibold text-label">
                    {entry.username}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {entry.can_request === false && (
                      <span className="tag tag-red">
                        {t("chat.widgets.requestsDisabled", { defaultValue: "Requests off" })}
                      </span>
                    )}
                    {totalHeld > 0 && (
                      <span className="tag tag-amber tabular-nums">
                        {t("chat.widgets.heldRequestsCount", {
                          count: totalHeld,
                          defaultValue: `${totalHeld} held`,
                        })}
                      </span>
                    )}
                  </div>
                </div>

                {hasMeters ? (
                  <div className="mt-2.5 space-y-2.5">
                    {movieMeter && (
                      <QuotaMeterRow
                        label={t("chat.widgets.moviesQuota")}
                        meter={movieMeter}
                        lang={lang}
                      />
                    )}
                    {showMeter && (
                      <QuotaMeterRow
                        label={t("chat.widgets.showsQuota")}
                        meter={showMeter}
                        lang={lang}
                      />
                    )}
                  </div>
                ) : (
                  <p className="mt-1.5 text-footnote text-label-3">
                    {t("chat.widgets.noQuotaLimit", {
                      defaultValue: "No request limit configured.",
                    })}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
