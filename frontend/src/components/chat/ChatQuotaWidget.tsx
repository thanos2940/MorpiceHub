import { Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  api,
  ApiError,
  NetworkError,
  RequestTimeoutError,
  resolveApiErrorCodeMessage,
  type ChatWidget,
  type QuotaMeter,
  type StuckReason,
} from "../../api";
import { useAppConfig } from "../../appConfig";
import {
  getActiveDownloadSpeed,
  humanEtaLabel,
  resolveDownloadPresentation,
} from "../../utils/media";
import { resolveQuotaWatchlistStatus } from "../../utils/chatWidgets";
import { ChatActionButton } from "../ChatBusyContext";
import { ChunkErrorBoundary, retryableLazy as lazy } from "../ChunkErrorBoundary";
import {
  AlertIcon,
  BookmarkIcon,
  CheckIcon,
  PlayIcon,
  SendIcon,
  Spinner,
  TrashIcon,
} from "../Icons";
import { ProgressBar } from "../Motion";
import { Poster } from "../Poster";
import { useStuckCopy } from "../StuckNotice";

type QuotaWatchlistData = Extract<ChatWidget, { kind: "quota_watchlist" }>;

const QuotaMeterRow = lazy(() =>
  import("../QuotaMeterRow").then((m) => ({ default: m.QuotaMeterRow })),
);

export function preloadQuotaMeterRow(): Promise<void> {
  return QuotaMeterRow.preload();
}

function QuotaMetersFallback({ count }: { count: number }) {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      aria-label={t("common.loading")}
      className={count > 1 ? "min-h-[96px] space-y-3" : "min-h-[44px] space-y-2"}
    >
      {Array.from({ length: count }).map((_, idx) => (
        <div key={idx} className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="skeleton h-3.5 w-24" />
            <div className="skeleton h-3.5 w-16" />
          </div>
          <div className="skeleton h-2 w-full rounded-full" />
        </div>
      ))}
    </div>
  );
}

export function QuotaWatchlistWidget({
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

  const meterCount = Number(Boolean(quotaState.movie_quota)) + Number(Boolean(quotaState.show_quota));
  const hasMeters = meterCount > 0;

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
          <ChunkErrorBoundary
            variant="compact"
            message={t("chat.errors.chunk_widgets_failed")}
            onRetry={QuotaMeterRow.reset}
          >
            <Suspense fallback={<QuotaMetersFallback count={meterCount} />}>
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
            </Suspense>
          </ChunkErrorBoundary>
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

export default QuotaWatchlistWidget;
