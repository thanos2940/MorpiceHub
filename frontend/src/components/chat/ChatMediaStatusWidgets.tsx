import { useTranslation } from "react-i18next";

import type { ChatWidget, StuckReason } from "../../api";
import { useAppConfig } from "../../appConfig";
import {
  getActiveDownloadSpeed,
  humanEtaLabel,
  resolveDownloadPresentation,
} from "../../utils/media";
import { ChatActionButton } from "../ChatBusyContext";
import {
  DownloadIcon,
  ExternalLinkIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  SendIcon,
  SubtitlesIcon,
} from "../Icons";
import { ProgressBar } from "../Motion";
import { Poster } from "../Poster";
import { useStuckCopy } from "../StuckNotice";

type MediaStatusData = Extract<ChatWidget, { kind: "media_status" }>;
type DownloadsData = Extract<ChatWidget, { kind: "downloads" }>;

export type MediaStatusWidgetData = MediaStatusData | DownloadsData;

export function MediaStatusWidget({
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
          <h2 className="line-clamp-2 break-words text-body font-semibold text-label" title={widget.title}>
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
        <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-3 border-t border-sep pt-3">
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

export function DownloadsWidget({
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
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="icon-tile tile-orange">
            <DownloadIcon className="h-[18px] w-[18px]" />
          </span>
          <h2 className="min-w-0 break-words text-body font-semibold text-label">{t("chat.widgets.downloadsTitle")}</h2>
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
              <div className="flex flex-col items-start gap-1.5 sm:flex-row sm:justify-between sm:gap-2">
                <p className="min-w-0 max-w-full sm:flex-1 line-clamp-2 break-words text-subhead font-semibold text-label" title={item.title}>
                  {item.title}
                </p>
                <span className={`tag tag-wrap sm:shrink-0 ${badgeClass}`}>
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

export default function ChatMediaStatusWidget({
  widget,
  onActionPrompt,
  onEscalate,
  canRequest = false,
  disabled,
}: {
  widget: MediaStatusWidgetData;
  onActionPrompt?: (prompt: string) => void;
  onEscalate?: (summary: string) => void;
  canRequest?: boolean;
  disabled: boolean;
}) {
  if (widget.kind === "media_status") {
    return (
      <MediaStatusWidget
        widget={widget}
        onActionPrompt={onActionPrompt}
        onEscalate={onEscalate}
        canRequest={canRequest}
        disabled={disabled}
      />
    );
  }
  return (
    <DownloadsWidget
      widget={widget}
      onEscalate={onEscalate}
      disabled={disabled}
    />
  );
}
