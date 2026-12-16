import { memo, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";

import {
  api,
  ApiError,
  NetworkError,
  type ChatWidget,
  type QuotaMeter,
  type StuckReason,
} from "../api";
import { useAppConfig } from "../appConfig";
import { humanEtaLabel } from "../utils/media";
import { useStuckCopy } from "./StuckNotice";
import {
  AlertIcon,
  BookmarkIcon,
  CheckIcon,
  ChevronRight,
  DiscordIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FilmIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  ServerIcon,
  ShieldIcon,
  SlidersIcon,
  Spinner,
  SubtitlesIcon,
  TrashIcon,
  TvIcon,
  XIcon,
} from "./Icons";
import { FadeImage } from "./Skeleton";

type MediaStatusData = Extract<ChatWidget, { kind: "media_status" }>;
type QuotaWatchlistData = Extract<ChatWidget, { kind: "quota_watchlist" }>;
type DownloadsData = Extract<ChatWidget, { kind: "downloads" }>;
type PlaybackData = Extract<ChatWidget, { kind: "playback" }>;
type SubtitlesStatusData = Extract<ChatWidget, { kind: "subtitles_status" }>;
type MediaTracksData = Extract<ChatWidget, { kind: "media_tracks" }>;
type AdminSessionsData = Extract<ChatWidget, { kind: "admin_sessions" }>;
type AdminHealthData = Extract<ChatWidget, { kind: "admin_health" }>;
type AdminApprovalsData = Extract<ChatWidget, { kind: "admin_approvals" }>;

function formatResetDate(raw: string | null | undefined, lang: "el" | "en"): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleDateString(lang === "el" ? "el-GR" : "en-US", {
    month: "short",
    day: "numeric",
  });
}

function localizeDownloadState(
  rawState: string | null | undefined,
  t: (key: string) => string,
): string {
  const normalized = (rawState || "").trim().toLowerCase();
  switch (normalized) {
    case "downloading":
      return t("status.stateDownloading");
    case "stalled":
      return t("status.stateStalled");
    case "paused":
      return t("status.statePaused");
    case "queued":
    case "delay":
      return t("status.stateQueued");
    case "checking":
      return t("status.stateChecking");
    case "seeding":
      return t("status.stateSeeding");
    case "completed":
      return t("status.stateCompleted");
    case "error":
    case "warning":
      return t("status.stateError");
    default:
      return t("status.stateDownloading");
  }
}

function progressToneClass(used: number, limit: number, exceeded: boolean): string {
  if (exceeded || used >= limit) return "hub-progress-danger";
  if (limit > 0 && used / limit >= 0.8) return "hub-progress-warn";
  return "hub-progress-ok";
}

function PosterThumb({
  src,
  alt,
  className = "h-24 w-16 rounded-[10px]",
}: {
  src: string | null | undefined;
  alt: string;
  className?: string;
}) {
  if (src) {
    return <FadeImage src={src} alt={alt} className={`${className} ring-1 ring-white/10`} />;
  }
  return (
    <span
      aria-hidden="true"
      className={`${className} flex shrink-0 items-center justify-center bg-fill-2 text-label-3`}
    >
      <FilmIcon className="h-5 w-5" />
    </span>
  );
}

export const ChatWidgets = memo(function ChatWidgets({
  widgets,
  onActionPrompt,
  onEscalate,
  disabled = false,
}: {
  widgets?: ChatWidget[];
  onActionPrompt?: (prompt: string) => void;
  onEscalate?: (summary: string) => void;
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
                disabled={disabled}
              />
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
  disabled,
}: {
  widget: MediaStatusData;
  onActionPrompt?: (prompt: string) => void;
  onEscalate?: (summary: string) => void;
  disabled: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { owner_name: ownerName } = useAppConfig();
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
  const stuckBlurb =
    dl && (dl.stuck || dl.stuck_reason || dl.stuck_explanation)
      ? getStuckCopy(dl.stuck_reason as StuckReason | null | undefined, dl.stuck_explanation).blurb
      : null;
  const pct = dl ? Math.max(0, Math.min(100, Number(dl.progress_percent || 0))) : 0;

  let statusTagClass = "tag-gray";
  let statusLabel = t("chat.widgets.statusNotOnServer");
  if (dl) {
    statusTagClass = dl.stuck ? "tag-amber" : "tag-orange";
    statusLabel = dl.stuck ? t("chat.widgets.stuckLabel") : t("chat.widgets.statusDownloading");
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
        <PosterThumb src={widget.poster} alt={widget.title} />

        <div className="min-w-0 flex-1">
          <h4 className="line-clamp-2 text-body font-semibold text-label" title={widget.title}>
            {widget.title}
          </h4>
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
              {isDownloading && !dl?.stuck && (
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
              {eta ? t("now.timeLeft", { time: eta }) : dlStateLabel}
              {dl.speed && <span className="tabular-nums text-label-3"> · {dl.speed}</span>}
            </span>
            <span className="shrink-0 font-semibold tabular-nums text-label">
              {Math.round(pct)}%
            </span>
          </div>
          <progress
            className={`hub-progress mt-1.5 ${dl.stuck ? "hub-progress-warn" : ""}`}
            value={pct}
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
              <DiscordIcon className="h-3.5 w-3.5 shrink-0" />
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

function QuotaMeterRow({
  label,
  meter,
  lang,
}: {
  label: string;
  meter: QuotaMeter;
  lang: "el" | "en";
}) {
  const { t } = useTranslation();
  const resetText = formatResetDate(meter.reset_date, lang);
  const hasLimit = meter.limit != null && meter.limit > 0;
  const hasCap = meter.watchlist_cap != null && meter.watchlist_cap > 0;

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-footnote">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-label">{label}</span>
          {meter.pending_held > 0 && (
            <span className="tag tag-amber">
              {t("chat.widgets.pendingHeld", { count: meter.pending_held })}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 tabular-nums text-label-2">
          <span>
            {meter.limit != null
              ? t("chat.widgets.quotaCount", { used: meter.used, limit: meter.limit })
              : t("chat.widgets.quotaUsedUnlimited", { used: meter.used })}
          </span>
          {hasCap && meter.watchlist_usage != null && (
            <span className="text-label-3">
              · {t("chat.widgets.watchlistCapCount", { used: meter.watchlist_usage, limit: meter.watchlist_cap })}
            </span>
          )}
          {resetText && (
            <span className="text-label-3">· {t("chat.widgets.resetsOn", { date: resetText })}</span>
          )}
        </div>
      </div>

      {hasLimit && (
        <progress
          className={`hub-progress ${progressToneClass(meter.used, meter.limit!, meter.exceeded || meter.watchlist_cap_exceeded)}`}
          value={Math.min(meter.used, meter.limit!)}
          max={meter.limit!}
          aria-label={`${label}: ${meter.used} / ${meter.limit}`}
        />
      )}
    </div>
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
        <h4 className="text-body font-semibold text-label">{t("chat.widgets.quotaTitle")}</h4>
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
            const isHeldStatus =
              item.status === "pending_approval" ||
              item.status === "held" ||
              item.status === "quota_exceeded" ||
              item.status === "watchlist_cap";
            const statusTone =
              isHeldStatus || item.status === "stuck"
                ? "tag-amber"
                : item.on_server || item.status === "available"
                  ? "tag-green"
                  : item.status === "downloading"
                    ? "tag-orange"
                    : "tag-gray";

            return (
              <li key={itemKey} className="px-3.5 py-2.5">
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <PosterThumb
                      src={item.thumb}
                      alt={item.title}
                      className="h-12 w-8 rounded-md"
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
                            {t(`chat.widgets.itemStatus.${item.status}`, {
                              defaultValue: item.status,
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
                {errMsg && <p className="mt-1.5 text-footnote text-danger">{errMsg}</p>}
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

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="icon-tile tile-orange">
            <DownloadIcon className="h-[18px] w-[18px]" />
          </span>
          <h4 className="text-body font-semibold text-label">{t("chat.widgets.downloadsTitle")}</h4>
        </div>
        {widget.total_download_speed && (
          <span className="tag tag-gray tabular-nums">
            {t("chat.widgets.totalSpeed", { speed: widget.total_download_speed })}
          </span>
        )}
      </div>

      <ul className="mt-3 space-y-3">
        {widget.items.map((item, idx) => {
          const pct = Math.max(0, Math.min(100, Number(item.progress_percent || 0)));
          const eta = item.eta ? humanEtaLabel(item.eta, lang) : null;
          const stateLabel = localizeDownloadState(item.state, t);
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
                <span className={`tag shrink-0 ${item.stuck ? "tag-amber" : "tag-orange"}`}>
                  {item.stuck ? t("chat.widgets.stuckLabel") : stateLabel}
                </span>
              </div>

              <div className="mt-1.5 flex items-baseline justify-between gap-3 text-footnote">
                <span className="min-w-0 truncate text-label-2">
                  {[eta ? t("now.timeLeft", { time: eta }) : null, item.speed]
                    .filter(Boolean)
                    .join(" · ") || stateLabel}
                </span>
                <span className="shrink-0 font-semibold tabular-nums text-label">
                  {Math.round(pct)}%
                </span>
              </div>

              <progress
                className={`hub-progress mt-1.5 ${item.stuck ? "hub-progress-warn" : ""}`}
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
                  <DiscordIcon className="h-3.5 w-3.5 shrink-0" />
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

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className={`icon-tile ${tileTone}`}>
            <TvIcon className="h-[18px] w-[18px]" />
          </span>
          <div className="min-w-0">
            <h4 className="truncate text-body font-semibold text-label" title={widget.title}>
              {widget.title}
            </h4>
            <p className="mt-0.5 text-footnote text-label-2">
              {[widget.player, widget.state].filter(Boolean).join(" · ")}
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

      {widget.reasons.length > 0 && (
        <ul className="mt-2.5 list-disc space-y-1 pl-5 text-footnote text-label-2">
          {widget.reasons.map((reason, idx) => (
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
  const { t } = useTranslation();

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex gap-3.5">
        <PosterThumb src={widget.poster} alt={widget.title} />

        <div className="min-w-0 flex-1">
          <h4 className="line-clamp-2 text-body font-semibold text-label" title={widget.title}>
            {widget.title}
          </h4>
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

      {widget.summary_note && (
        <p className="mt-2.5 text-footnote text-label-2">{widget.summary_note}</p>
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

  const hasGreekSub = subtitleTracks.some((sub) => {
    const langStr = `${sub.language ?? ""} ${sub.language_code ?? ""}`.toLowerCase();
    return langStr.includes("greek") || langStr.includes("ελλην") || langStr === "ell" || langStr === "el";
  });

  const bitrateMbps =
    video?.bitrate && video.bitrate > 0 ? `${(video.bitrate / 1000).toFixed(1)} Mbps` : null;

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex items-start gap-3">
        {widget.poster ? (
          <PosterThumb src={widget.poster} alt={widget.title} className="h-16 w-11 rounded-lg" />
        ) : (
          <span className="icon-tile tile-blue h-10 w-10 rounded-[11px]">
            <SlidersIcon className="h-[18px] w-[18px]" />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <h4 className="line-clamp-2 text-body font-semibold text-label" title={widget.title}>
            {widget.title}
          </h4>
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
                      <span>{track.language || track.title || "Audio"}</span>
                      {meta && <span className="font-mono opacity-85">{meta}</span>}
                      {track.selected && (
                        <span className="opacity-85">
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
                      <span>{track.language || track.title || "Subtitles"}</span>
                      {details && <span className="opacity-85">({details})</span>}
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
          <h4 className="text-body font-semibold text-label">
            {widget.title || t("chat.widgets.adminSessionsTitle", { defaultValue: "Live server streams" })}
          </h4>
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
                      {[session.player || session.product, session.state, bwMbps]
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

                {diag?.reasons && diag.reasons.length > 0 && (
                  <ul className="mt-2 list-disc space-y-0.5 pl-4 text-footnote text-label-2">
                    {diag.reasons.map((r, rIdx) => (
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

  const hasAlerts = radarrWarnings.length > 0 || sonarrWarnings.length > 0;

  return (
    <section className="rounded-card bg-surface p-4 animate-fade-up">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className={`icon-tile ${hasAlerts ? "tile-amber" : "tile-green"}`}>
            <ServerIcon className="h-[18px] w-[18px]" />
          </span>
          <h4 className="text-body font-semibold text-label">
            {widget.title || t("chat.widgets.adminHealthTitle", { defaultValue: "Server health" })}
          </h4>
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
                : info.reachable
                  ? "tag-green"
                  : "tag-red";
              const label = !info.configured
                ? t("chat.widgets.serviceUnconfigured", { defaultValue: "Not configured" })
                : info.reachable
                  ? t("chat.widgets.serviceOnline", { defaultValue: "Online" })
                  : t("chat.widgets.serviceOffline", { defaultValue: "Unreachable" });
              return (
                <li key={name}>
                  <span className={`tag ${tone}`}>
                    <span className="capitalize">{name}</span>
                    <span className="opacity-85">· {label}</span>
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
      ) : (
        services.length > 0 && (
          <p className="mt-3 text-footnote text-positive">
            {t("chat.widgets.allServicesHealthy", {
              defaultValue: "All configured services are reachable.",
            })}
          </p>
        )
      )}
    </section>
  );
}

function AdminApprovalsWidget({
  widget,
  onActionPrompt,
  disabled,
}: {
  widget: AdminApprovalsData;
  onActionPrompt?: (prompt: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const items = widget.items ?? [];
  const [actedIds, setActedIds] = useState<Record<string, "approve" | "reject">>({});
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
    setActedIds((prev) => ({ ...prev, [item.id]: decision }));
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
          <h4 className="text-body font-semibold text-label">
            {widget.title ||
              t("chat.widgets.adminApprovalsTitle", { defaultValue: "Pending approvals" })}
          </h4>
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
            const acted = actedIds[item.id];
            const approveText = t("chat.widgets.approve", { defaultValue: "Approve" });
            const rejectText = t("chat.widgets.reject", { defaultValue: "Reject" });

            return (
              <li key={itemKey} className="px-3.5 py-3">
                <div className="flex items-start gap-3">
                  <PosterThumb
                    src={item.thumb}
                    alt={item.title}
                    className="h-14 w-10 rounded-md"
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
                      disabled={disabled || Boolean(acted)}
                      onClick={() => handleDecision(item, "approve")}
                      aria-label={`${approveText} — ${item.title}`}
                      className="btn btn-sm btn-filled gap-1.5"
                    >
                      <CheckIcon className="h-3.5 w-3.5 [stroke-width:2.5]" />
                      <span>{approveText}</span>
                    </button>
                    <button
                      type="button"
                      disabled={disabled || Boolean(acted)}
                      onClick={() => handleDecision(item, "reject")}
                      aria-label={`${rejectText} — ${item.title}`}
                      className="btn btn-sm btn-destructive-tinted gap-1.5"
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
