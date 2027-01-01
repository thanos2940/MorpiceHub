import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";

import type { RequestSearchCandidate } from "../../api";
import {
  AlertIcon,
  CheckIcon,
  ClockIcon,
  SearchIcon,
  Spinner,
} from "../../components/Icons";
import { EmptyState } from "../../components/EmptyState";
import { Poster } from "../../components/Poster";
import { ServiceStatusNotice } from "../../components/ServiceStatusNotice";
import { SearchRowsSkeleton } from "../../components/MediaSkeletons";
import { haptic } from "../../utils/haptics";
import {
  DISCOVER_STATUS_BADGE,
  buildDiscoverStatusIndex,
  matchDiscoverCandidateStatus,
  normalizeRequestMediaType,
  resolveDiscoverCandidateStatus,
  type DiscoverRequestStatus,
  type RequestItemWithKey,
  type RequestedSessionEntry,
  type RequestedSessionOutcome,
} from "../Requests";

export type DiscoverSearchType = "all" | "movie" | "show";

export interface DiscoverSearchSectionProps {
  searchType: DiscoverSearchType;
  onSearchTypeChange: (next: DiscoverSearchType) => void;
  searching: boolean;
  hasSearched: boolean;
  searchError: boolean;
  searchMaintenance: boolean;
  committedQuery: string;
  candidates: RequestSearchCandidate[];
  visibleRequests: RequestItemWithKey[];
  watchlistHeldItems?: RequestItemWithKey[];
  requestingKeys: Record<string, boolean>;
  requestedKeys: Record<string, RequestedSessionEntry>;
  hiddenWatchlistKeys: ReadonlySet<string>;
  onRetrySearch: () => void;
  onClearSearch: () => void;
  onRequest: (candidate: RequestSearchCandidate) => void;
  canRequest?: boolean;
}

const DiscoverCandidateRow = memo(function DiscoverCandidateRow({
  candidate,
  existingStatus,
  isRequesting,
  sessionOutcome,
  canRequest = true,
  onRequest,
}: {
  candidate: RequestSearchCandidate;
  existingStatus: DiscoverRequestStatus | null;
  isRequesting: boolean;
  sessionOutcome: RequestedSessionOutcome | null;
  canRequest?: boolean;
  onRequest: (candidate: RequestSearchCandidate) => void;
}) {
  const { t } = useTranslation();
  const effectiveStatus: DiscoverRequestStatus | null =
    sessionOutcome === "quota_exceeded" && (!existingStatus || existingStatus === "queued")
      ? "held"
      : existingStatus ?? (sessionOutcome === "already_available" ? "completed" : null);
  const isSessionRequested = !effectiveStatus && sessionOutcome === "watchlist_submitted";
  const isRequested = Boolean(effectiveStatus || isSessionRequested);
  const isDisabledByPermission = !canRequest && !isRequested;
  const mediaTypeLabel =
    normalizeRequestMediaType(candidate.media_type) === "movie"
      ? t("subtitles.movie")
      : t("subtitles.show");
  const badgeConfig = effectiveStatus ? DISCOVER_STATUS_BADGE[effectiveStatus] : null;
  const badgeLabel =
    effectiveStatus === "held" && candidate.held_reason === "pending_approval"
      ? t("requests.heldPendingApprovalTag")
      : badgeConfig
        ? t(badgeConfig.labelKey)
        : "";
  const statusToneClass = badgeConfig
    ? badgeConfig.toneClass
    : isSessionRequested
      ? "bg-positive/[0.14] text-positive"
      : isDisabledByPermission
        ? "bg-fill-2 text-label-2"
        : "btn-tinted";

  const metadataLine = [candidate.year, mediaTypeLabel].filter(Boolean).join(" · ");

  return (
    <li className="row items-start gap-3.5 py-3 sm:items-center">
      <Poster
        src={candidate.thumb}
        alt={candidate.title}
        className="h-[72px] w-12 shrink-0 rounded-lg transition-transform duration-300 ease-smooth hover:scale-[1.03]"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-2.5 sm:flex-row sm:items-center sm:gap-3.5">
        <div className="min-w-0 flex-1">
          <p
            className="line-clamp-2 text-body font-semibold text-label"
            title={candidate.title}
          >
            {candidate.title}
          </p>
          <p className="mt-0.5 text-subhead tabular-nums text-label-2">
            {metadataLine}
          </p>
          {candidate.summary && (
            <p className="mt-1 line-clamp-2 text-footnote text-label-3 sm:line-clamp-1">
              {candidate.summary}
            </p>
          )}
        </div>
        <button
          type="button"
          disabled={isRequesting || isRequested || isDisabledByPermission}
          onClick={() => {
            haptic();
            void onRequest(candidate);
          }}
          className={[
            "btn btn-sm shrink-0 disabled:opacity-100",
            "max-w-full self-start whitespace-normal sm:self-center",
            statusToneClass,
          ].join(" ")}
        >
          {isRequesting ? (
            <Spinner className="h-4 w-4" />
          ) : badgeConfig ? (
            <>
              {badgeConfig.icon === "check" ? (
                <CheckIcon className="h-4 w-4 [stroke-width:2.6]" />
              ) : badgeConfig.icon === "alert" ? (
                <AlertIcon className="h-4 w-4 [stroke-width:2.2]" />
              ) : (
                <ClockIcon className="h-4 w-4 [stroke-width:2.2]" />
              )}
              <span>{badgeLabel}</span>
            </>
          ) : isSessionRequested ? (
            <>
              <CheckIcon className="h-4 w-4 [stroke-width:2.6] animate-pop-in" />
              <span>{t("requests.requested")}</span>
            </>
          ) : isDisabledByPermission ? (
            <span>{t("requests.requestsDisabledButton")}</span>
          ) : (
            <span>{t("requests.request")}</span>
          )}
        </button>
      </div>
    </li>
  );
});

const EMPTY_HELD_ITEMS: RequestItemWithKey[] = [];

export default function DiscoverSearchSection({
  searchType,
  onSearchTypeChange,
  searching,
  hasSearched,
  searchError,
  searchMaintenance,
  committedQuery,
  candidates,
  visibleRequests,
  watchlistHeldItems = EMPTY_HELD_ITEMS,
  requestingKeys,
  requestedKeys,
  hiddenWatchlistKeys,
  onRetrySearch,
  onClearSearch,
  onRequest,
  canRequest = true,
}: DiscoverSearchSectionProps) {
  const { t } = useTranslation();

  const discoverStatusIndex = useMemo(
    () =>
      buildDiscoverStatusIndex(
        watchlistHeldItems.length > 0
          ? [...visibleRequests, ...watchlistHeldItems]
          : visibleRequests,
        hiddenWatchlistKeys,
      ),
    [visibleRequests, watchlistHeldItems, hiddenWatchlistKeys],
  );
  const candidateStatuses = useMemo(
    () =>
      candidates.map((c) => {
        const clientStatus = matchDiscoverCandidateStatus(c, discoverStatusIndex);
        return resolveDiscoverCandidateStatus(c, clientStatus, hiddenWatchlistKeys);
      }),
    [candidates, discoverStatusIndex, hiddenWatchlistKeys],
  );

  return (
    /* Search results replace the list while a query is typed, as in any
       iOS search: two stacked lists competed for the same attention. */
    <section className="animate-fade-in" aria-busy={searching}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2" role="group" aria-label={t("requests.typeFilterAria")}>
          {(
            [
              { key: "all", label: t("requests.tabs.all") },
              { key: "movie", label: t("requests.filterMovies") },
              { key: "show", label: t("requests.filterShows") },
            ] as const
          ).map((opt) => (
            <button
              key={opt.key}
              type="button"
              aria-pressed={searchType === opt.key}
              onClick={() => onSearchTypeChange(opt.key)}
              className="pill"
            >
              {opt.label}
            </button>
          ))}
        </div>
        <h2 className="group-header pb-0">
          {searching
            ? t("requests.searching")
            : t("requests.resultsCount", { count: candidates.length })}
        </h2>
      </div>

      {candidates.length > 0 ? (
        <div className="space-y-3">
          {searchMaintenance && (
            <ServiceStatusNotice
              kind="maintenance"
              variant="banner"
              message={t("requests.searchMaintenanceBlurb")}
              onRetry={onRetrySearch}
              retrying={searching}
            />
          )}
          {searchError && (
            <ServiceStatusNotice
              kind="degraded"
              variant="banner"
              message={t("requests.searchFailed")}
              onRetry={onRetrySearch}
              retrying={searching}
            />
          )}
          <ul
            className={
              searching ? "group-list opacity-50 pointer-events-none" : "group-list"
            }
          >
            {candidates.map((c, idx) => (
              <DiscoverCandidateRow
                key={c.rating_key}
                candidate={c}
                existingStatus={candidateStatuses[idx] ?? null}
                isRequesting={Boolean(requestingKeys[c.rating_key])}
                sessionOutcome={
                  !hiddenWatchlistKeys.has(c.rating_key) && requestedKeys[c.rating_key]
                    ? requestedKeys[c.rating_key].outcome ?? "watchlist_submitted"
                    : null
                }
                canRequest={canRequest}
                onRequest={onRequest}
              />
            ))}
          </ul>
        </div>
      ) : hasSearched && !searching ? (
        searchMaintenance && !searchError ? (
          <ServiceStatusNotice
            kind="maintenance"
            variant="empty"
            framed
            title={t("requests.searchMaintenanceTitle")}
            message={t("requests.searchMaintenanceBlurb")}
            onRetry={onRetrySearch}
            retrying={searching}
            secondaryAction={
              <button type="button" onClick={onClearSearch} className="btn btn-plain">
                {t("requests.clearSearch")}
              </button>
            }
          />
        ) : searchError ? (
          <div role="alert" className="flex flex-col items-center rounded-card bg-surface px-6 py-10 text-center">
            <span className="flex h-12 w-12 items-center justify-center rounded-full bg-warning/[0.12] text-warning">
              <AlertIcon className="h-6 w-6" />
            </span>
            <p className="mt-3 text-body font-semibold text-label">{t("requests.searchFailed")}</p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={onRetrySearch}
                className="btn btn-sm btn-gray"
              >
                {t("common.retry")}
              </button>
              <button
                type="button"
                onClick={onClearSearch}
                className="btn btn-sm btn-plain"
              >
                {t("requests.clearSearch")}
              </button>
            </div>
          </div>
        ) : (
          <EmptyState
            framed
            icon={<SearchIcon className="h-7 w-7" />}
            title={t("requests.noCandidatesTitle")}
            blurb={t("requests.noCandidates", { query: committedQuery })}
            action={
              <button
                type="button"
                onClick={onClearSearch}
                className="btn btn-gray"
              >
                {t("requests.clearSearch")}
              </button>
            }
          />
        )
      ) : (
        <SearchRowsSkeleton count={4} />
      )}
    </section>
  );
}
