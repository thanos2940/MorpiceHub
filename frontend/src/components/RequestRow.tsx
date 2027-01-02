import { memo, useId, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";

import type { UserRequestItem } from "../api";
import { useAppConfig } from "../appConfig";
import { useOfflineActionGuard } from "../hooks/useOfflineActionGuard";
import {
  getActiveDownloadSpeed,
  humanEtaLabel,
  isIdleDownloadSpeed,
  isIdleDownloadState,
} from "../utils/media";
import {
  AlertIcon,
  ChatIcon,
  CheckIcon,
  ChevronDown,
  ExternalLinkIcon,
  MoreHorizontalIcon,
  PlayIcon,
  SearchIcon,
  SendIcon,
  Spinner,
  SubtitlesIcon,
  TrashIcon,
} from "./Icons";
import { useReportIssue } from "./Layout";
import { AnimatedProgress } from "./Motion";
import { Poster } from "./Poster";
import { StuckReasonBlock, isKnownStuckReason } from "./StuckNotice";

export type RequestItemWithKey = UserRequestItem & { rating_key?: string | null };
export type CardSubtitleState = "available" | "in_progress";

export type RequestRowCode =
  | "stuck"
  | "failed"
  | "held"
  | "downloading"
  | "searching"
  | "missing_subtitles"
  | "available"
  | "cancelled"
  | "unknown";

export type RequestRowTone = "danger" | "warning" | "accent" | "info" | "neutral" | "positive";

export interface RequestRowState {
  code: RequestRowCode;
  params: Record<string, unknown>;
}

export interface RequestRowStatus extends RequestRowState {
  label: string;
  tone: RequestRowTone;
  /** Whole percentage to print and draw, or `null` when there is nothing to show. */
  progress: number | null;
  /** A transfer is under way, so the row may show live motion. */
  active: boolean;
}

const KNOWN_CODES: ReadonlySet<string> = new Set<RequestRowCode>([
  "stuck",
  "failed",
  "held",
  "downloading",
  "searching",
  "missing_subtitles",
  "available",
  "cancelled",
]);

const TONE_TEXT: Record<RequestRowTone, string> = {
  danger: "text-danger-text",
  warning: "text-warning",
  accent: "text-accent-text",
  info: "text-info",
  neutral: "text-label-2",
  positive: "text-positive",
};

const TONE_BAR: Record<RequestRowTone, string> = {
  danger: "bg-danger",
  warning: "bg-warning",
  accent: "bg-accent",
  info: "bg-info",
  neutral: "bg-label-3",
  positive: "bg-positive",
};

const requestDateFormatters = new Map<string, Intl.DateTimeFormat>();

export function formatRequestDate(iso: string, lang: "el" | "en"): string {
  const locale = lang === "el" ? "el-GR" : "en-US";
  let fmt = requestDateFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });
    requestDateFormatters.set(locale, fmt);
  }
  return fmt.format(new Date(iso));
}

/**
 * Whether a real speed measurement backs `download_speed`. Missing telemetry is
 * "unknown", never "0 B/s": only a measured zero may be presented as idle.
 */
export function hasLiveSpeed(item: UserRequestItem): boolean {
  const speed = item.download_speed as string | number | null | undefined;
  if (speed == null || speed === "") return false;
  if (typeof item.has_live_speed === "boolean") return item.has_live_speed;
  const derived = item.derived_state?.params?.has_live_speed;
  return typeof derived === "boolean" ? derived : true;
}

/** A download measured as not moving yet: 0% and a known-zero transfer speed. */
export function isIdleDownload(item: UserRequestItem): boolean {
  return (
    item.status === "downloading" &&
    hasLiveSpeed(item) &&
    isIdleDownloadState({ progress: item.progress, speed: item.download_speed, stuck: false })
  );
}

export function canKickstart(item: UserRequestItem): boolean {
  if (!item.in_library || Boolean(item.held_reason) || Boolean(item.needs_owner)) {
    return false;
  }
  if (item.status === "completed" || item.status === "cancelled" || item.status === "importing") {
    return false;
  }
  if (item.status === "queued" || item.status === "stuck") {
    return true;
  }
  if (item.monitored === false) {
    return true;
  }
  if (item.status === "downloading") {
    return hasLiveSpeed(item) && isIdleDownloadSpeed(item.download_speed);
  }
  return false;
}

function clampProgress(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
}

/** Snapshots cached before the server sent `derived_state` only have raw fields. */
function deriveLegacyState(item: UserRequestItem): RequestRowState {
  if (item.status === "stuck") return { code: "stuck", params: {} };
  if (item.status === "cancelled") return { code: "cancelled", params: {} };
  if (item.held_reason) return { code: "held", params: { reason: item.held_reason } };
  if (item.status === "completed") return { code: "available", params: {} };
  if (item.status === "downloading" || item.status === "importing" || item.status === "queued") {
    return { code: "downloading", params: { substate: item.status } };
  }
  return { code: "unknown", params: {} };
}

/** Resolve the one state a row presents, preferring the server's `derived_state`. */
export function resolveRequestState(item: UserRequestItem): RequestRowState {
  const derived = item.derived_state;
  const state: RequestRowState = derived?.code
    ? {
        code: KNOWN_CODES.has(derived.code) ? (derived.code as RequestRowCode) : "unknown",
        params: derived.params ?? {},
      }
    : deriveLegacyState(item);

  // The server files every queued request under `downloading`. Until something
  // has transferred, the person is still waiting for a release to be found.
  if (
    state.code === "downloading" &&
    state.params.substate === "queued" &&
    clampProgress(item.progress) <= 0
  ) {
    return { code: "searching", params: state.params };
  }
  return state;
}

export function resolveRequestRowStatus(
  item: UserRequestItem,
  t: TFunction,
  options: { offline?: boolean; subBadge?: CardSubtitleState | null } = {},
): RequestRowStatus {
  const state = resolveRequestState(item);
  const pct = clampProgress(item.progress);
  const base = { ...state, progress: null, active: false };

  switch (state.code) {
    case "stuck": {
      const reason = item.stuck_reason ?? (state.params.reason as string | undefined);
      const stuck = t("requests.status.stuck");
      return {
        ...base,
        tone: "danger",
        label: isKnownStuckReason(reason)
          ? `${stuck} · ${t(`status.stuck.reasons.${reason}.title`)}`
          : stuck,
        progress: pct > 0 ? pct : null,
      };
    }
    case "failed":
      return { ...base, tone: "danger", label: t("subtitles.state.failed") };
    case "held": {
      const reason = item.held_reason ?? state.params.reason;
      return {
        ...base,
        tone: "warning",
        label:
          reason === "quota_exceeded" || reason === "watchlist_cap"
            ? t("requests.heldTag")
            : t("requests.heldPendingApprovalTag"),
      };
    }
    case "downloading": {
      const substate = state.params.substate;
      if (substate === "importing" || substate === "moving") {
        return { ...base, tone: "info", label: t("requests.status.importing"), progress: 100 };
      }
      const progress = pct > 0 ? pct : null;
      if (substate === "checking") {
        return { ...base, tone: "info", label: t("status.stateChecking"), progress };
      }
      if (substate === "queued") {
        return { ...base, tone: "neutral", label: t("requests.status.queued"), progress };
      }
      if (isIdleDownload(item)) {
        return { ...base, tone: "neutral", label: t("requests.waitingToStart") };
      }
      return {
        ...base,
        tone: "accent",
        label: t("requests.status.downloading"),
        progress,
        active: true,
      };
    }
    case "searching":
      return {
        ...base,
        tone: "neutral",
        label: options.offline
          ? t("requests.status.queued")
          : item.in_library
            ? t("requests.waitingForDownload")
            : t("requests.syncingFromWatchlist"),
      };
    case "missing_subtitles":
      // The member's own subtitle job is fresher than the library scan.
      if (options.subBadge === "in_progress") {
        return { ...base, tone: "info", label: t("requests.subtitlesInProgressBadge") };
      }
      if (options.subBadge !== "available") {
        return {
          ...base,
          tone: "warning",
          label: `${t("subtitles.title")}: ${t("subtitles.state.requestable")}`,
        };
      }
      return { ...base, tone: "positive", label: t("requests.status.completed") };
    case "available":
      return {
        ...base,
        tone: "positive",
        label:
          state.params.partial === true
            ? t("chat.widgets.partialEpisodes")
            : t("requests.status.completed"),
      };
    case "cancelled":
      return { ...base, tone: "neutral", label: t("requests.status.cancelled") };
    default:
      return {
        ...base,
        tone: "neutral",
        label: t(`requests.status.${item.status}`, {
          defaultValue: t("requests.status.queued"),
        }),
      };
  }
}

type RowAction = "report" | "search" | "assistant" | "subtitles" | "plex";

export interface RequestRowProps {
  item: RequestItemWithKey;
  ratingKey: string | null;
  lang: "el" | "en";
  offline?: boolean;
  canRequest?: boolean;
  searchingNow: boolean;
  kickstartCooldown: boolean;
  removingWatchlist: boolean;
  subtitlesConfigured: boolean;
  subBadge: CardSubtitleState | null;
  onSearchNow: (item: RequestItemWithKey, ratingKey: string | null) => void;
  onRemoveWatchlist: (item: RequestItemWithKey, ratingKey: string) => void;
  onAskAssistant: (item: RequestItemWithKey) => void;
  onCancel: (item: RequestItemWithKey) => void;
  actionsOpen?: boolean;
  onOpenActions?: (item: RequestItemWithKey) => void;
}

/**
 * One request as a compact row: poster, title, a single status line, a thin
 * progress bar and at most one primary action. Everything else (speed, ETA,
 * reasons, dates, secondary actions) waits behind the disclosure chevron.
 */
export const RequestRow = memo(function RequestRow({
  item,
  ratingKey,
  lang,
  offline = false,
  canRequest = true,
  searchingNow,
  kickstartCooldown,
  removingWatchlist,
  subtitlesConfigured,
  subBadge,
  onSearchNow,
  onRemoveWatchlist,
  onAskAssistant,
  onCancel,
  actionsOpen = false,
  onOpenActions,
}: RequestRowProps) {
  const { t } = useTranslation();
  const { openReportIssue } = useReportIssue();
  const { owner_name: owner } = useAppConfig();
  const offlineGuard = useOfflineActionGuard({ offline });
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);

  const status = resolveRequestRowStatus(item, t, { offline, subBadge });
  const isStuck = status.code === "stuck";
  const isLive = status.active && !offline;
  const isCompleted = item.status === "completed";
  const isCancelled = item.status === "cancelled";
  const isPlayable = (isCompleted || item.has_file === true) && !isCancelled;

  const showSubtitles = subtitlesConfigured && isPlayable;
  const showPlex = Boolean(item.plex_url) && isPlayable;
  const showRemoveWatchlist = Boolean(isCompleted && ratingKey);
  const showCancel = !isCompleted && !isCancelled;
  const canSearchNow = canRequest && canKickstart(item);
  const showAssistant =
    !isStuck &&
    (Boolean(item.held_reason) ||
      item.status === "queued" ||
      status.code === "held" ||
      status.code === "failed");
  const stuckSummary = t("requests.stuckCardSummary", { title: item.title });

  const primary: RowAction | null = isStuck
    ? item.needs_owner
      ? "report"
      : canSearchNow
        ? "search"
        : null
    : canSearchNow
      ? "search"
      : status.code === "held" || status.code === "failed"
        ? "assistant"
        : status.code === "missing_subtitles" && showSubtitles && subBadge !== "available"
          ? "subtitles"
          : showPlex
            ? "plex"
            : showSubtitles
              ? "subtitles"
              : null;

  // Stuck rows keep their rarely needed actions in the page's shared sheet, so
  // the disclosure is left to explain what went wrong.
  const showOverflow =
    isStuck && (showCancel || showRemoveWatchlist || showSubtitles || showPlex);

  const eta = humanEtaLabel(item.eta, lang);
  const speed = hasLiveSpeed(item) ? getActiveDownloadSpeed(item.download_speed) : null;
  const isTransferring = status.code === "downloading";
  const telemetry = !isTransferring
    ? null
    : offline
      ? t("requests.lastKnownProgress")
      : status.progress === 100 && status.tone === "info"
        ? t("requests.importingToLibrary")
        : [eta && t("now.timeLeft", { time: eta }), speed].filter(Boolean).join(" · ") || null;
  const heldReason = item.held_reason;
  const showPausedNote = item.monitored === false && canSearchNow;
  const subtitleNote =
    subBadge === "in_progress"
      ? t("requests.subtitlesInProgressBadge")
      : subBadge === "available"
        ? t("requests.subtitlesReadyBadge")
        : null;
  const detailMeta = [item.created_at && formatRequestDate(item.created_at, lang), subtitleNote]
    .filter(Boolean)
    .join(" · ");

  const subtitlesDeepLink = `/subtitles?title=${encodeURIComponent(item.title)}&type=${encodeURIComponent(
    item.media_type === "movie" ? "movie" : "show",
  )}${item.year != null ? `&year=${item.year}` : ""}`;

  const renderAction = (action: RowAction, tone: string) => {
    const className = `btn btn-sm btn-wrap gap-1.5 ${tone}`;
    switch (action) {
      case "report":
        return (
          <button
            type="button"
            {...offlineGuard.getActionProps()}
            onClick={() => openReportIssue({ initialSummary: stuckSummary })}
            className={className}
          >
            <SendIcon className="h-4 w-4 shrink-0" />
            <span>{t("status.stuck.reportInApp", { owner })}</span>
          </button>
        );
      case "search":
        return (
          <button
            type="button"
            {...offlineGuard.getActionProps(searchingNow || kickstartCooldown)}
            onClick={() => onSearchNow(item, ratingKey)}
            aria-label={`${t("requests.searchNow")} — ${item.title}`}
            className={className}
          >
            {searchingNow ? (
              <Spinner className="h-4 w-4 shrink-0" />
            ) : kickstartCooldown ? (
              <CheckIcon className="h-4 w-4 shrink-0 animate-pop-in" />
            ) : (
              <SearchIcon className="h-4 w-4 shrink-0" />
            )}
            <span>
              {kickstartCooldown ? t("requests.searchDispatched") : t("requests.searchNow")}
            </span>
          </button>
        );
      case "assistant":
        return (
          <button
            type="button"
            {...offlineGuard.getActionProps()}
            onClick={() => onAskAssistant(item)}
            aria-label={`${t("requests.askAssistant")} — ${item.title}`}
            className={className}
          >
            <ChatIcon className="h-4 w-4 shrink-0" />
            <span>{t("requests.askAssistant")}</span>
          </button>
        );
      case "subtitles": {
        const label =
          subBadge != null ? t("requests.openSubtitles") : t("requests.requestSubtitles");
        return (
          <Link
            to={subtitlesDeepLink}
            aria-label={`${label} — ${item.title}`}
            className={className}
          >
            <SubtitlesIcon className="h-4 w-4 shrink-0" />
            <span>{label}</span>
          </Link>
        );
      }
      case "plex":
        return (
          <a
            href={item.plex_url!}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`${t("requests.watchOnPlex")} — ${item.title}`}
            className={className}
          >
            <PlayIcon className="h-3.5 w-3.5 shrink-0 fill-current" />
            <span>{t("requests.watchOnPlex")}</span>
            <ExternalLinkIcon className="h-3.5 w-3.5 shrink-0 opacity-80" />
          </a>
        );
    }
  };

  const showSecondarySubtitles = !isStuck && showSubtitles && primary !== "subtitles";
  const showSecondaryPlex = !isStuck && showPlex && primary !== "plex";
  const showSecondaryAssistant = showAssistant && primary !== "assistant";
  const showInlineRemove = !isStuck && showRemoveWatchlist;
  const showInlineCancel = !isStuck && showCancel;
  const hasSecondaryActions =
    showSecondarySubtitles ||
    showSecondaryPlex ||
    showSecondaryAssistant ||
    showInlineRemove ||
    showInlineCancel;
  const hasOfflineGatedAction =
    primary === "report" ||
    primary === "search" ||
    showAssistant ||
    showInlineRemove ||
    showInlineCancel;
  const showOfflineHint = offline && hasOfflineGatedAction;
  const hasDetails =
    isStuck ||
    Boolean(telemetry) ||
    Boolean(heldReason) ||
    showPausedNote ||
    Boolean(detailMeta) ||
    hasSecondaryActions ||
    showOfflineHint;

  return (
    <article
      className={`card-interactive group flex flex-col rounded-[18px] bg-surface p-3.5 ring-1 ring-inset ${
        isStuck
          ? "bg-danger/[0.025] ring-danger/20"
          : isLive
            ? "ring-accent/20"
            : "ring-white/[0.06]"
      }`}
    >
      <div className="flex items-start gap-3">
        <Poster
          src={item.poster ?? item.thumb}
          alt=""
          className="h-[72px] w-12 shrink-0 rounded-[10px]"
          iconClassName="h-5 w-5"
        />

        {/* Only fixed-width siblings share this line, so the title always keeps
            the rest of the row and wraps by word instead of being squeezed. */}
        <div className="min-w-0 flex-1">
          <h2
            className="line-clamp-2 min-w-0 break-words text-[15px] font-semibold leading-snug tracking-[-0.01em] text-label"
            title={item.title}
          >
            {item.title}
          </h2>
          <p className="mt-0.5 text-caption text-label-3">
            {[
              item.year,
              item.season != null
                ? item.episode != null
                  ? `S${String(item.season).padStart(2, "0")}E${String(item.episode).padStart(2, "0")}`
                  : `${t("requests.season")} ${item.season}`
                : null,
              item.media_type === "movie" ? t("subtitles.movie") : t("subtitles.show"),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          <p
            data-state={status.code}
            className={`mt-1.5 flex min-w-0 items-start gap-1.5 text-footnote font-medium ${TONE_TEXT[status.tone]}`}
          >
            {isStuck || status.code === "failed" ? (
              <AlertIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            ) : (
              <span
                aria-hidden="true"
                className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-current ${isLive ? "dot-live" : ""}`}
              />
            )}
            <span className="min-w-0 break-words leading-snug">{status.label}</span>
            {status.progress != null && (
              <span className="ml-auto shrink-0 font-semibold tabular-nums">
                {Math.round(status.progress)}%
              </span>
            )}
          </p>
          {status.progress != null && (
            <AnimatedProgress
              value={Math.max(2, status.progress)}
              active={isLive}
              className="mt-2 !h-[3px]"
              toneClass={TONE_BAR[status.tone]}
              ariaLabel={t("chat.widgets.progressLabel", { title: item.title })}
            />
          )}
        </div>

        {hasDetails && (
          <button
            type="button"
            onClick={() => setDetailsOpen((open) => !open)}
            aria-expanded={detailsOpen}
            aria-controls={detailsId}
            aria-label={`${t("home.mobileNotice.showMore")} — ${item.title}`}
            className="-mr-2 -mt-1.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-label-3 transition-colors hover:bg-fill hover:text-label-2"
          >
            <ChevronDown
              className={`h-5 w-5 transition-transform duration-300 ${detailsOpen ? "rotate-180" : ""}`}
            />
          </button>
        )}
      </div>

      {(primary || showOverflow) && (
        <div className="mt-2.5 flex items-center gap-2 pl-[60px]">
          {primary &&
            renderAction(
              primary,
              isStuck
                ? primary === "report"
                  ? "min-w-0 flex-1 bg-danger/[0.12] text-danger-text ring-1 ring-inset ring-danger/20 hover:bg-danger/[0.18] active:bg-danger/[0.24]"
                  : "btn-tinted"
                : primary === "plex" || (primary === "subtitles" && subBadge != null)
                  ? "btn-gray"
                  : "btn-tinted",
            )}
          {showOverflow && (
            <button
              type="button"
              onClick={() => onOpenActions?.(item)}
              aria-haspopup="dialog"
              aria-expanded={actionsOpen}
              aria-label={`${t("common.moreActions")} — ${item.title}`}
              className="btn btn-gray hit-44 h-9 w-9 shrink-0 rounded-full px-0"
            >
              <MoreHorizontalIcon className="h-4 w-4 shrink-0" />
            </button>
          )}
        </div>
      )}

      {hasDetails && (
        <div id={detailsId} className="disclosure-panel" data-open={detailsOpen}>
          <div>
            {isStuck && (
              <StuckReasonBlock
                reason={item.stuck_reason}
                message={item.stuck_message}
                stuckForSeconds={item.stuck_for_seconds}
                detail={item.stuck_detail}
                lang={lang}
                summary={stuckSummary}
                hideActions
              />
            )}
            <div
              className={`mt-3 space-y-2 text-footnote text-label-2 ${isStuck ? "" : "border-t border-sep pt-3"}`}
            >
              {telemetry && <p className="tabular-nums">{telemetry}</p>}
              {heldReason && (
                <p>
                  {t(`requests.heldReason.${heldReason}`, {
                    defaultValue: t("requests.heldReason.pending_approval"),
                  })}
                </p>
              )}
              {showPausedNote && <p>{t("requests.unmonitoredNote")}</p>}
              {detailMeta && <p className="text-label-3">{detailMeta}</p>}
              {showOfflineHint && <p id={offlineGuard.hintId}>{offlineGuard.hintText}</p>}
              {hasSecondaryActions && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {showSecondaryPlex && renderAction("plex", "btn-gray")}
                  {showSecondarySubtitles && renderAction("subtitles", "btn-gray")}
                  {showSecondaryAssistant && renderAction("assistant", "btn-gray")}
                  {showInlineRemove && (
                    <button
                      type="button"
                      {...offlineGuard.getActionProps(removingWatchlist)}
                      onClick={() => {
                        if (ratingKey) onRemoveWatchlist(item, ratingKey);
                      }}
                      aria-label={`${t("requests.removeFromWatchlist")} — ${item.title}`}
                      className="btn btn-sm btn-gray btn-wrap gap-1.5 text-label-2 hover:text-danger-text"
                    >
                      {removingWatchlist ? (
                        <Spinner className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <TrashIcon className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span>{t("requests.removeFromWatchlist")}</span>
                    </button>
                  )}
                  {showInlineCancel && (
                    <button
                      type="button"
                      {...offlineGuard.getActionProps()}
                      onClick={() => onCancel(item)}
                      aria-label={`${t("requests.cancelRequest")} — ${item.title}`}
                      className="btn btn-sm btn-wrap px-3 text-danger-text"
                    >
                      {t("requests.cancelRequest")}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </article>
  );
});
