import { useId, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import type { UserQuotaSummary } from "../../api";
import { useAppConfig } from "../../appConfig";
import { AlertIcon, ChevronDown } from "../../components/Icons";
import { ContactOwnerActions, StuckBadge } from "../../components/StuckNotice";
import { formatShortDate } from "../../utils/dateFormat";

function formatQuotaCompactSummary(
  quota: UserQuotaSummary,
  t: TFunction,
): string | null {
  const hasMovie = Boolean(quota.movie && quota.movie.limit != null && quota.movie.limit > 0);
  const hasShow = Boolean(quota.show && quota.show.limit != null && quota.show.limit > 0);
  if (hasMovie && hasShow && quota.movie && quota.show) {
    return t("requests.mobileAlert.quotaCompactPair", {
      mUsed: quota.movie.used,
      mLimit: quota.movie.limit,
      sUsed: quota.show.used,
      sLimit: quota.show.limit,
    });
  }
  if (hasMovie && quota.movie) {
    return t("requests.quotaBannerMovies", {
      used: quota.movie.used,
      limit: quota.movie.limit,
    });
  }
  if (hasShow && quota.show) {
    return t("requests.quotaBannerShows", {
      used: quota.show.used,
      limit: quota.show.limit,
    });
  }
  const watchlistCap = quota.movie?.watchlist_cap ?? quota.show?.watchlist_cap ?? null;
  const watchlistUsage = quota.movie?.watchlist_usage ?? quota.show?.watchlist_usage ?? null;
  if (watchlistCap != null && watchlistCap > 0 && watchlistUsage != null) {
    return t("chat.widgets.watchlistCapCount", {
      used: watchlistUsage,
      limit: watchlistCap,
    });
  }
  return null;
}

function QuotaMeterDetails({
  quota,
  lang,
  hideTitle = false,
  headingAs = "p",
}: {
  quota: UserQuotaSummary;
  lang: "el" | "en";
  hideTitle?: boolean;
  headingAs?: "h2" | "p";
}) {
  const { t } = useTranslation();
  const rawReset = quota.movie?.reset_date || quota.show?.reset_date;
  const resetDate = formatShortDate(rawReset, lang);
  const exceeded = Boolean(quota.any_exceeded);

  const movieCap = quota.movie?.watchlist_cap;
  const movieUsage = quota.movie?.watchlist_usage;
  const showCap = quota.show?.watchlist_cap;
  const showUsage = quota.show?.watchlist_usage;
  const watchlistCap = movieCap ?? showCap ?? null;
  const watchlistUsage = movieUsage ?? showUsage ?? null;

  const hasMovieBar = Boolean(quota.movie && quota.movie.limit != null && quota.movie.limit > 0);
  const hasShowBar = Boolean(quota.show && quota.show.limit != null && quota.show.limit > 0);
  const HeadingTag = headingAs;

  return (
    <div className="min-w-0 flex-1">
      {(!hideTitle || (watchlistCap != null && watchlistCap > 0 && watchlistUsage != null) || resetDate) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {!hideTitle && (
            <HeadingTag
              className={
                exceeded
                  ? "text-body font-semibold text-label"
                  : "text-subhead font-semibold text-label"
              }
            >
              {exceeded ? t("requests.quotaBannerTitle") : t("requests.quotaMeterTitle")}
            </HeadingTag>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {watchlistCap != null && watchlistCap > 0 && watchlistUsage != null && (
              <span
                className={`tag tabular-nums ${
                  watchlistUsage >= watchlistCap ? "tag-amber" : "tag-gray"
                }`}
              >
                {t("chat.widgets.watchlistCapCount", {
                  used: watchlistUsage,
                  limit: watchlistCap,
                })}
              </span>
            )}
            {resetDate && (
              <span className="tag tag-gray">
                {t("requests.quotaBannerReset", { date: resetDate })}
              </span>
            )}
          </div>
        </div>
      )}

      {exceeded && (
        <p className="mt-1 text-subhead text-label-2">{t("requests.quotaBannerBody")}</p>
      )}

      {(hasMovieBar || hasShowBar) && (
        <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {hasMovieBar && quota.movie && quota.movie.limit != null && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-caption text-label-2 tabular-nums">
                <span>{t("chat.widgets.moviesQuota")}</span>
                <span>
                  {quota.movie.used}/{quota.movie.limit}
                </span>
              </div>
              <progress
                className={`hub-progress ${
                  quota.movie.exceeded || quota.movie.watchlist_cap_exceeded
                    ? "hub-progress-danger"
                    : quota.movie.used / quota.movie.limit >= 0.8
                      ? "hub-progress-warn"
                      : "hub-progress-ok"
                }`}
                value={Math.min(quota.movie.used, quota.movie.limit)}
                max={quota.movie.limit}
                aria-label={t("requests.quotaBannerMovies", {
                  used: quota.movie.used,
                  limit: quota.movie.limit,
                })}
              />
            </div>
          )}
          {hasShowBar && quota.show && quota.show.limit != null && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-caption text-label-2 tabular-nums">
                <span>{t("chat.widgets.showsQuota")}</span>
                <span>
                  {quota.show.used}/{quota.show.limit}
                </span>
              </div>
              <progress
                className={`hub-progress ${
                  quota.show.exceeded || quota.show.watchlist_cap_exceeded
                    ? "hub-progress-danger"
                    : quota.show.used / quota.show.limit >= 0.8
                      ? "hub-progress-warn"
                      : "hub-progress-ok"
                }`}
                value={Math.min(quota.show.used, quota.show.limit)}
                max={quota.show.limit}
                aria-label={t("requests.quotaBannerShows", {
                  used: quota.show.used,
                  limit: quota.show.limit,
                })}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function MobileRequestsAlertStrip({
  quota,
  showQuota,
  stuckCount,
  stuckSummary,
  showStuck,
  lang,
  initialExpanded = false,
}: {
  quota: UserQuotaSummary | null;
  showQuota: boolean;
  stuckCount: number;
  stuckSummary: string;
  showStuck: boolean;
  lang: "el" | "en";
  initialExpanded?: boolean;
}) {
  const { t } = useTranslation();
  const { owner_name: owner, discord_invite_url: discordInvite } = useAppConfig();
  const [expanded, setExpanded] = useState(initialExpanded);
  const panelId = useId();

  const hasQuota = showQuota && Boolean(quota);
  const hasStuck = showStuck && stuckCount > 0;

  if (!hasStuck && !hasQuota) return null;

  // Stuck downloads always take priority on mobile because they need an owner report.
  if (hasStuck) {
    const hasSecondaryDiscord = Boolean(discordInvite);
    const hasDisclosure = hasQuota || hasSecondaryDiscord;
    const quotaTitle = quota?.any_exceeded
      ? t("requests.quotaBannerTitle")
      : t("requests.quotaMeterTitle");
    const quotaCompact = quota ? formatQuotaCompactSummary(quota, t) : null;
    const disclosureLabel = hasQuota
      ? t("requests.mobileAlert.secondaryNotice", {
          count: 1,
          summary: quotaTitle,
        })
      : t("requests.mobileAlert.moreContactOptions", { owner });

    return (
      <section
        aria-label={t("requests.mobileAlert.regionLabel")}
        className="mb-4 overflow-hidden rounded-card bg-surface ring-1 ring-inset ring-warning/25 animate-fade-down sm:hidden"
      >
        <div className="space-y-3 p-3.5">
          <div className="flex items-start gap-3">
            <span className="icon-tile tile-amber">
              <AlertIcon className="h-[18px] w-[18px] [stroke-width:2]" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <h2 className="text-subhead font-semibold leading-snug text-label">
                  {t("status.stuck.bannerTitle", { count: stuckCount })}
                </h2>
                <StuckBadge className="shrink-0" />
              </div>
              <p
                className={`mt-0.5 text-footnote leading-snug text-label-2 ${
                  !expanded && hasDisclosure ? "line-clamp-2" : ""
                }`}
              >
                {t("status.stuck.bannerBlurb", { owner })}
              </p>
            </div>
          </div>
          <ContactOwnerActions
            summary={stuckSummary}
            compact
            mode={hasQuota && hasSecondaryDiscord ? "all" : "primary"}
          />
        </div>

        {hasDisclosure && (
          <div className="border-t border-sep">
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={panelId}
              onClick={() => setExpanded((v) => !v)}
              className="flex min-h-[44px] w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-fill focus-visible:outline-offset-[-2px]"
            >
              <span className="flex min-w-0 flex-1 items-start gap-2">
                <span
                  aria-hidden="true"
                  className={`mt-[0.45em] h-1.5 w-1.5 shrink-0 rounded-full ${
                    quota?.any_exceeded ? "bg-warning" : "bg-accent"
                  }`}
                />
                <span className="min-w-0 flex-1">
                  <span className="block whitespace-normal break-words text-caption font-medium leading-snug text-label">
                    {disclosureLabel}
                  </span>
                  {hasQuota && quotaCompact && (
                    <span className="mt-0.5 block text-caption leading-snug text-label-2 tabular-nums">
                      {quotaCompact}
                    </span>
                  )}
                </span>
              </span>
              <ChevronDown
                className={`h-4 w-4 shrink-0 text-label-3 transition-transform duration-300 ease-spring ${
                  expanded ? "rotate-180" : ""
                }`}
              />
            </button>

            <div
              id={panelId}
              aria-hidden={!expanded}
              className={`grid transition-[grid-template-rows,opacity] duration-300 ease-spring ${
                expanded ? "grid-rows-[1fr] opacity-100" : "invisible grid-rows-[0fr] opacity-0"
              }`}
            >
              <div className="overflow-hidden">
                <div className="space-y-3 border-t border-sep px-3.5 pb-3.5 pt-3">
                  {!hasQuota && hasSecondaryDiscord && (
                    <ContactOwnerActions summary={stuckSummary} compact mode="secondary" />
                  )}
                  {hasQuota && quota && <QuotaMeterDetails quota={quota} lang={lang} hideTitle />}
                </div>
              </div>
            </div>
          </div>
        )}
      </section>
    );
  }

  // Quota-only compact collapsible strip on mobile.
  if (!quota) return null;
  const exceeded = Boolean(quota.any_exceeded);
  const compactCounts = formatQuotaCompactSummary(quota, t);
  const quotaTitle = exceeded ? t("requests.quotaBannerTitle") : t("requests.quotaMeterTitle");

  return (
    <section
      aria-label={quotaTitle}
      className={`mb-4 overflow-hidden rounded-card bg-surface animate-fade-down sm:hidden ${
        exceeded ? "ring-1 ring-inset ring-warning/25" : ""
      }`}
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((v) => !v)}
        className="flex min-h-[44px] w-full items-center justify-between gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-fill focus-visible:outline-offset-[-2px]"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2.5">
          {exceeded && (
            <span className="icon-tile tile-amber shrink-0">
              <AlertIcon className="h-[18px] w-[18px] [stroke-width:2]" />
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="block whitespace-normal break-words text-subhead font-semibold leading-snug text-label">
              {quotaTitle}
            </span>
            {compactCounts && (
              <span className="block whitespace-normal break-words text-caption leading-snug text-label-2 tabular-nums">
                {compactCounts}
              </span>
            )}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          {exceeded && (
            <span className="tag tag-amber">{t("requests.mobileAlert.quotaExceededTag")}</span>
          )}
          <ChevronDown
            className={`h-4 w-4 text-label-3 transition-transform duration-300 ease-spring ${
              expanded ? "rotate-180" : ""
            }`}
          />
        </span>
      </button>

      <div
        id={panelId}
        aria-hidden={!expanded}
        className={`grid transition-[grid-template-rows,opacity] duration-300 ease-spring ${
          expanded ? "grid-rows-[1fr] opacity-100" : "invisible grid-rows-[0fr] opacity-0"
        }`}
      >
        <div className="overflow-hidden">
          <div className="border-t border-sep px-3.5 pb-3.5 pt-3">
            <QuotaMeterDetails quota={quota} lang={lang} hideTitle />
          </div>
        </div>
      </div>
    </section>
  );
}

export function QuotaMeterBanner({
  quota,
  lang,
}: {
  quota: UserQuotaSummary;
  lang: "el" | "en";
}) {
  const { t } = useTranslation();
  const exceeded = Boolean(quota.any_exceeded);

  return (
    <section
      aria-label={exceeded ? t("requests.quotaBannerTitle") : t("requests.quotaMeterTitle")}
      className={`mb-4 rounded-card bg-surface animate-fade-down ${
        exceeded
          ? "p-4 ring-1 ring-inset ring-warning/25 sm:p-5"
          : "px-4 py-3.5"
      }`}
    >
      <div className="flex items-start gap-3">
        {exceeded && (
          <span className="icon-tile tile-amber">
            <AlertIcon className="h-[18px] w-[18px] [stroke-width:2]" />
          </span>
        )}
        <QuotaMeterDetails quota={quota} lang={lang} headingAs="h2" />
      </div>
    </section>
  );
}

export interface RequestsQuotaAlertsProps {
  quota: UserQuotaSummary | null;
  showQuota: boolean;
  stuckCount: number;
  stuckSummary: string;
  showStuck: boolean;
  lang: "el" | "en";
}

export default function RequestsQuotaAlerts({
  quota,
  showQuota,
  stuckCount,
  stuckSummary,
  showStuck,
  lang,
}: RequestsQuotaAlertsProps) {
  return (
    <>
      <MobileRequestsAlertStrip
        quota={quota}
        showQuota={showQuota}
        stuckCount={stuckCount}
        stuckSummary={stuckSummary}
        showStuck={showStuck}
        lang={lang}
      />
      {showQuota && quota && (
        <div className="hidden sm:block">
          <QuotaMeterBanner quota={quota} lang={lang} />
        </div>
      )}
    </>
  );
}
