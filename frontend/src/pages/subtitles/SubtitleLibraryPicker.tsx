import { memo, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";

import type {
  SubtitleCandidate,
  SubtitleEpisode,
  SubtitleLookup,
} from "../../api";
import {
  AlertIcon,
  CheckIcon,
  ChevronRight,
  SearchIcon,
  SubtitlesIcon,
} from "../../components/Icons";
import { EmptyState } from "../../components/EmptyState";
import { InlineErrorBanner } from "../../components/InlineErrorBanner";
import { Poster } from "../../components/Poster";
import { ScrollFadeStrip } from "../../components/ScrollFadeStrip";
import { ServiceStatusNotice, resolveStatusBanner } from "../../components/ServiceStatusNotice";
import { SearchRowsSkeleton } from "../../components/MediaSkeletons";
import { RowsSkeleton } from "../../components/RowsSkeleton";

type Scope = number | "all";

const DONE_TONE = "tag-green";
const WORKING_TONE = "tag-orange";
const WAITING_TONE = "tag-amber";
const BAD_TONE = "tag-red";
const QUIET_TONE = "tag-gray";

const TONE: Record<string, string> = {
  available: DONE_TONE,
  completed: DONE_TONE,
  complete: DONE_TONE,
  requestable: WAITING_TONE,
  in_progress: WORKING_TONE,
  queued: WORKING_TONE,
  extracting: WORKING_TONE,
  translating: WORKING_TONE,
  paused: WAITING_TONE,
  partial: WAITING_TONE,
  unavailable: BAD_TONE,
  failed: BAD_TONE,
  errored: BAD_TONE,
  cancelled: QUIET_TONE,
  not_downloaded: QUIET_TONE,
};

function episodeLabel(e: { season: number | null; episode: number | null }): string | null {
  if (e.season == null || e.episode == null) return null;
  return `S${String(e.season).padStart(2, "0")}E${String(e.episode).padStart(2, "0")}`;
}

function redoable(e: SubtitleEpisode): boolean {
  return e.state === "available" && e.retranslatable !== false;
}

function StateBadge({ state, group = "state" }: { state: string; group?: "state" | "status" }) {
  const { t } = useTranslation();
  const isLive = state === "translating" || state === "extracting" || state === "in_progress";
  return (
    <span className={`tag ${TONE[state] ?? QUIET_TONE}`}>
      {isLive && (
        <span
          aria-hidden="true"
          className="dot-live h-1.5 w-1.5 rounded-full bg-current"
        />
      )}
      {t(`subtitles.${group}.${state}`, { defaultValue: state })}
    </span>
  );
}

const SeasonRow = memo(function SeasonRow({
  season,
  selectable = false,
  checked = false,
  onToggle,
  onOpen,
}: {
  season: SubtitleLookup["seasons"][number];
  selectable?: boolean;
  checked?: boolean;
  onToggle?: (seasonNumber: number) => void;
  onOpen: (seasonNumber: number) => void;
}) {
  const { t } = useTranslation();
  const missing = Math.max(0, season.downloaded - season.with_subtitle);
  return (
    <li className="flex items-center">
      {selectable && onToggle && (
        <button
          type="button"
          role="checkbox"
          aria-checked={checked}
          aria-label={t("subtitles.season", { season: season.season })}
          onClick={() => onToggle(season.season)}
          className="flex h-12 w-12 shrink-0 items-center justify-center pl-2"
        >
          <span
            className={[
              "flex h-6 w-6 items-center justify-center rounded-full transition-all duration-300 ease-spring",
              checked ? "bg-accent text-accent-on" : "ring-[1.5px] ring-inset ring-label-3",
            ].join(" ")}
          >
            {checked && <CheckIcon className="h-3.5 w-3.5 [stroke-width:3]" />}
          </span>
        </button>
      )}
      <button
        type="button"
        onClick={() => onOpen(season.season)}
        className={`row row-press flex-1 ${selectable ? "pl-1" : ""}`}
      >
        <span className="block min-w-0 flex-1">
          <span className="block text-body text-label">
            {t("subtitles.season", { season: season.season })}
          </span>
          <span className="mt-0.5 block text-footnote text-label-2">
            {t("subtitles.seasonHave", { have: season.with_subtitle, downloaded: season.downloaded })}
          </span>
        </span>
        {missing > 0 ? (
          <span className={`tag ${WAITING_TONE}`}>{t("subtitles.seasonMissing", { count: missing })}</span>
        ) : (
          <StateBadge state="available" />
        )}
        <ChevronRight className="h-5 w-5 shrink-0 text-label-3" />
      </button>
    </li>
  );
});

const EpisodeRow = memo(function EpisodeRow({
  episode,
  redoMode,
  selectable,
  checked,
  onToggle,
}: {
  episode: SubtitleEpisode;
  redoMode: boolean;
  selectable: boolean;
  checked: boolean;
  onToggle: (episodeNumber: number) => void;
}) {
  const { t } = useTranslation();
  const label = episodeLabel(episode);

  // One quiet line under the title: what is happening, where it came from, or why not.
  let note = "";
  if (episode.state === "in_progress" && episode.detail) {
    note = t(`subtitles.state.${episode.detail}`, { defaultValue: "" });
  } else if (episode.queue_position) {
    note = t("subtitles.queuePosition", { n: episode.queue_position });
  } else if (episode.state === "available") {
    note =
      redoMode && episode.retranslatable === false
        ? t("subtitles.notRedoable")
        : episode.origin
          ? t(`subtitles.origin.${episode.origin}`)
          : episode.detail
            ? t(`subtitles.reason.${episode.detail}`, { defaultValue: "" })
            : "";
  } else if (episode.detail) {
    note = t(`subtitles.reason.${episode.detail}`, { defaultValue: "" });
  }

  const deemphasized = redoMode && !selectable && episode.state !== "requestable";

  const body = (
    <>
      {selectable && (
        <span
          className={[
            "flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-all duration-300 ease-spring",
            checked ? "bg-accent text-accent-on" : "ring-[1.5px] ring-inset ring-label-3",
          ].join(" ")}
        >
          {checked && <CheckIcon className="h-3.5 w-3.5 [stroke-width:3]" />}
        </span>
      )}
      <span className="block min-w-0 flex-1">
        {label && (
          <span className={`block font-mono text-footnote ${deemphasized ? "text-label-3" : "text-label-2"}`}>
            {label}
          </span>
        )}
        <span className={`block truncate text-body ${deemphasized ? "text-label-2" : "text-label"}`}>
          {episode.title}
        </span>
        {note && (
          <span className={`mt-0.5 block text-footnote ${deemphasized ? "text-label-3" : "text-label-2"}`}>
            {note}
          </span>
        )}
      </span>
      <StateBadge state={episode.state} />
    </>
  );

  return (
    <li>
      {selectable ? (
        <button
          type="button"
          role="checkbox"
          aria-checked={checked}
          onClick={() => {
            if (episode.episode != null) onToggle(episode.episode);
          }}
          className="row row-press"
        >
          {body}
        </button>
      ) : (
        <div className="row">{body}</div>
      )}
    </li>
  );
});

export interface SubtitleLibraryPickerProps {
  configured: boolean;
  hasQuery: boolean;
  selected: SubtitleCandidate | null;
  candidates: SubtitleCandidate[];
  candidateButtonRefs: MutableRefObject<Map<string, HTMLButtonElement>>;
  hasSearched: boolean;
  searching: boolean;
  searchError: string | null;
  /** Localized service names behind an incomplete search, or null when all answered. */
  maintenanceServices: string | null;
  degradedServices: string | null;
  committedQuery: string;
  onChooseCandidate: (candidate: SubtitleCandidate) => void;
  onRetrySearch: () => void;
  onClearSearch: () => void;
  isShow: boolean;
  downloadedSeasons: SubtitleCandidate["seasons"];
  scope: Scope | null;
  onPickScope: (next: Scope) => void;
  lookupLoading: boolean;
  lookupError: string | null;
  onRetryLookup: () => void;
  lookup: SubtitleLookup | null;
  redo: boolean;
  redoHint: string;
  onSetRedo: (next: boolean) => void;
  isWhole: boolean;
  workSeasons: SubtitleLookup["seasons"];
  seasons: SubtitleLookup["seasons"];
  pickedSeasons: ReadonlySet<number>;
  onSelectAllSeasons: () => void;
  onClearSeasons: () => void;
  onToggleSeason: (seasonNumber: number) => void;
  pickable: SubtitleEpisode[];
  episodes: SubtitleEpisode[];
  picked: ReadonlySet<number>;
  onSelectAllEpisodes: () => void;
  onClearEpisodes: () => void;
  onTogglePick: (episodeNumber: number) => void;
  hasWork: boolean;
  canOfferRedo: boolean;
}

export default function SubtitleLibraryPicker({
  configured,
  hasQuery,
  selected,
  candidates,
  candidateButtonRefs,
  hasSearched,
  searching,
  searchError,
  maintenanceServices,
  degradedServices,
  committedQuery,
  onChooseCandidate,
  onRetrySearch,
  onClearSearch,
  isShow,
  downloadedSeasons,
  scope,
  onPickScope,
  lookupLoading,
  lookupError,
  onRetryLookup,
  lookup,
  redo,
  redoHint,
  onSetRedo,
  isWhole,
  workSeasons,
  seasons,
  pickedSeasons,
  onSelectAllSeasons,
  onClearSeasons,
  onToggleSeason,
  pickable,
  episodes,
  picked,
  onSelectAllEpisodes,
  onClearEpisodes,
  onTogglePick,
  hasWork,
  canOfferRedo,
}: SubtitleLibraryPickerProps) {
  const { t } = useTranslation();
  const searchBanner = resolveStatusBanner({
    hasMaintenance: maintenanceServices !== null,
    hasDegraded: degradedServices !== null,
    maintenanceServices,
    degradedServices,
    maintenanceMessage:
      maintenanceServices !== null
        ? t("requests.statusBanner.maintenance", { services: maintenanceServices })
        : null,
    maintenanceSubmessage: t("requests.statusBanner.resultsIncomplete"),
    degradedMessage:
      degradedServices !== null
        ? t("requests.statusBanner.degraded", { services: degradedServices })
        : null,
    degradedSubmessage: t("requests.statusBanner.resultsIncomplete"),
    mixedMessage:
      maintenanceServices !== null && degradedServices !== null
        ? t("requests.statusBanner.mixed", {
            maintenance: maintenanceServices,
            degraded: degradedServices,
          })
        : null,
    mixedSubmessage: t("requests.statusBanner.resultsIncomplete"),
  });

  return (
    <>
      {/* Search results */}
      {configured && hasQuery && !selected && (
        <section className="animate-fade-in">
          {candidates.length > 0 ? (
            <div className="space-y-3">
              {searchBanner && (
                <ServiceStatusNotice
                  kind={searchBanner.kind}
                  variant="banner"
                  message={searchBanner.message}
                  submessage={searchBanner.submessage}
                  retrying={searching}
                  onRetry={onRetrySearch}
                />
              )}
              <ul className="group-list">
                {candidates.map((c) => (
                  <li key={c.key}>
                    <button
                      ref={(el) => {
                        if (el) candidateButtonRefs.current.set(c.key, el);
                        else candidateButtonRefs.current.delete(c.key);
                      }}
                      type="button"
                      onClick={() => onChooseCandidate(c)}
                      className="row row-press gap-3.5 py-3"
                    >
                      <Poster src={c.poster} className="h-[72px] w-12 rounded-lg" />
                      <span className="min-w-0 flex-1">
                        <span className="line-clamp-2 text-body font-medium text-label">
                          {c.title}
                        </span>
                        <span className="block text-subhead text-label-2">
                          {[c.year, c.media_type === "movie" ? t("subtitles.movie") : t("subtitles.show")]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </span>
                      <ChevronRight className="h-5 w-5 shrink-0 text-label-3" />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : hasSearched && !searching && searchError ? (
            <div role="alert" className="flex flex-col items-center rounded-card bg-surface px-6 py-10 text-center">
              <span className="flex h-12 w-12 items-center justify-center rounded-full bg-warning/[0.12] text-warning">
                <AlertIcon className="h-6 w-6" />
              </span>
              <p className="mt-3 text-body font-semibold text-label">{searchError}</p>
              <button
                type="button"
                onClick={onRetrySearch}
                className="btn btn-sm btn-gray mt-4"
              >
                {t("common.retry")}
              </button>
            </div>
          ) : hasSearched && !searching && maintenanceServices !== null ? (
            <ServiceStatusNotice
              kind="maintenance"
              variant="empty"
              framed
              title={t("subtitles.searchMaintenanceTitle")}
              message={t("subtitles.searchMaintenanceBlurb", { services: maintenanceServices })}
              onRetry={onRetrySearch}
              secondaryAction={
                <button type="button" onClick={onClearSearch} className="btn btn-plain">
                  {t("subtitles.clearSearch")}
                </button>
              }
            />
          ) : hasSearched && !searching && degradedServices !== null ? (
            <ServiceStatusNotice
              kind="degraded"
              variant="empty"
              framed
              title={t("subtitles.searchDegradedTitle")}
              message={t("subtitles.searchDegradedBlurb", { services: degradedServices })}
              onRetry={onRetrySearch}
              secondaryAction={
                <button type="button" onClick={onClearSearch} className="btn btn-plain">
                  {t("subtitles.clearSearch")}
                </button>
              }
            />
          ) : hasSearched && !searching ? (
            <EmptyState
              framed
              icon={<SearchIcon className="h-7 w-7" />}
              title={t("subtitles.noResultsTitle")}
              blurb={t("subtitles.noResults", { query: committedQuery })}
              action={
                <button
                  type="button"
                  onClick={onClearSearch}
                  className="btn btn-gray"
                >
                  {t("subtitles.clearSearch")}
                </button>
              }
            />
          ) : (
            <SearchRowsSkeleton count={4} />
          )}
        </section>
      )}

      {/* The chosen title */}
      {selected && (
        <section className="animate-push-in">
          <div className="flex items-center gap-3">
            <Poster
              src={selected.poster}
              className="h-16 w-11 shrink-0 rounded-lg ring-1 ring-white/[0.08]"
              iconClassName="h-5 w-5"
            />
            <div className="min-w-0 flex-1">
              <p className="text-subhead font-medium text-label-2 [overflow-wrap:anywhere]">
                {[
                  selected.year,
                  selected.media_type === "movie" ? t("subtitles.movie") : t("subtitles.show"),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
          </div>

          {isShow && (
            <ScrollFadeStrip className="mt-2.5" scrollClassName="pb-1">
              {downloadedSeasons.length > 1 && (
                <button
                  type="button"
                  aria-pressed={scope === "all"}
                  onClick={() => onPickScope("all")}
                  className="pill"
                >
                  {t("subtitles.wholeShow")}
                </button>
              )}
              {downloadedSeasons.map((s) => (
                <button
                  key={s.season}
                  type="button"
                  aria-pressed={scope === s.season}
                  onClick={() => onPickScope(s.season)}
                  className="pill"
                >
                  {t("subtitles.season", { season: s.season })}
                </button>
              ))}
            </ScrollFadeStrip>
          )}

          <div className="mt-2">
            {lookupLoading ? (
              <RowsSkeleton count={4} />
            ) : lookup ? (
              <>
                {lookupError && (
                  <InlineErrorBanner message={lookupError} onRetry={onRetryLookup} className="mb-4" />
                )}
                {redo && (
                  <div className="mb-4 flex items-start gap-3 rounded-[16px] bg-accent/[0.1] p-4 animate-fade-up">
                    <SubtitlesIcon className="mt-0.5 h-5 w-5 shrink-0 text-accent-text" />
                    <div className="min-w-0 flex-1">
                      <p className="text-body font-semibold text-label">{t("subtitles.redoTitle")}</p>
                      <p className="mt-0.5 text-subhead text-label-2">{redoHint}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => onSetRedo(false)}
                      className="btn btn-plain -my-2 -mr-2 shrink-0 text-subhead"
                    >
                      {t("subtitles.redoCancel")}
                    </button>
                  </div>
                )}

                {isWhole ? (
                  <>
                    {workSeasons.length > 1 && (
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-3">
                        <button
                          type="button"
                          onClick={onSelectAllSeasons}
                          className="btn btn-sm btn-tinted"
                        >
                          {t("subtitles.selectAll")}
                        </button>
                        {pickedSeasons.size > 0 && (
                          <button
                            type="button"
                            onClick={onClearSeasons}
                            className="btn btn-sm btn-gray text-label-2"
                          >
                            {t("subtitles.clear")}
                          </button>
                        )}
                      </div>
                    )}
                    <ul className="group-list">
                      {seasons.map((s) => {
                        const canSelect = redo
                          ? s.downloaded > 0
                          : Math.max(0, s.downloaded - s.with_subtitle) > 0;
                        return (
                          <SeasonRow
                            key={s.season}
                            season={s}
                            selectable={canSelect}
                            checked={pickedSeasons.has(s.season)}
                            onToggle={onToggleSeason}
                            onOpen={onPickScope}
                          />
                        );
                      })}
                    </ul>
                  </>
                ) : (
                  <>
                    {isShow && pickable.length > 1 && (
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-3">
                        <button
                          type="button"
                          onClick={onSelectAllEpisodes}
                          className="btn btn-sm btn-tinted"
                        >
                          {redo ? t("subtitles.selectAll") : t("subtitles.selectMissing")}
                        </button>
                        {picked.size > 0 && (
                          <button
                            type="button"
                            onClick={onClearEpisodes}
                            className="btn btn-sm btn-gray text-label-2"
                          >
                            {t("subtitles.clear")}
                          </button>
                        )}
                      </div>
                    )}

                    <ul className="group-list">
                      {episodes.map((e, i) => (
                        <EpisodeRow
                          key={`${e.season}-${e.episode}-${i}`}
                          episode={e}
                          redoMode={redo}
                          selectable={
                            isShow && e.episode != null && (redo ? redoable(e) : e.state === "requestable")
                          }
                          checked={e.episode != null && picked.has(e.episode)}
                          onToggle={onTogglePick}
                        />
                      ))}
                    </ul>
                  </>
                )}

                {!hasWork &&
                  // While something is being made its badge says so; "nothing
                  // missing" would read as if the request had been dropped.
                  !episodes.some((e) => e.state === "in_progress") && (
                    <div className="mt-3 rounded-card bg-surface px-4 py-4">
                      <p className="text-subhead text-label-2">
                        {isShow && downloadedSeasons.length === 0
                          ? t("subtitles.noDownloadedEpisodes")
                          : redo
                            ? t("subtitles.redoNone")
                            : t("subtitles.nothingMissing")}
                      </p>
                    </div>
                  )}

                {/* The way to a new translation stays quiet: most visits
                    are for missing subtitles, not bad ones. */}
                {!redo && canOfferRedo && (
                  <div className="mt-3 flex justify-center">
                    <button
                      type="button"
                      onClick={() => onSetRedo(true)}
                      className="btn btn-plain text-subhead text-label-2"
                    >
                      {t("subtitles.redoLink")}
                    </button>
                  </div>
                )}
              </>
            ) : lookupError ? (
              <InlineErrorBanner message={lookupError} onRetry={onRetryLookup} />
            ) : null}
          </div>
        </section>
      )}
    </>
  );
}
