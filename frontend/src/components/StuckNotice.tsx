import { useTranslation } from "react-i18next";

import type { StuckReason } from "../api";
import { useAppConfig } from "../appConfig";
import { useOptionalAuth } from "../auth";
import { AlertIcon, SendIcon } from "./Icons";
import { useReportIssue } from "./Layout";

/**
 * Everything the UI says about a download that has stopped for good.
 *
 * The audience here is someone who asked for a film and is now wondering where
 * it went. They do not know what an import is, cannot see the disk, and did
 * nothing wrong — so every string in this file answers three questions in
 * order: what happened, whether it is on them, and who fixes it.
 */

/** Reason codes the copy catalogue covers; anything else falls back to `unknown`. */
export const KNOWN_REASONS: readonly StuckReason[] = [
  "no_space",
  "import_failed",
  "import_stuck",
  "permissions",
  "no_seeds",
  "stalled",
  "no_metadata",
  "download_error",
  "client_offline",
  "paused",
  "unknown",
];

export function isKnownStuckReason(
  reason: string | null | undefined,
): reason is StuckReason {
  return Boolean(reason) && (KNOWN_REASONS as readonly string[]).includes(reason!);
}

export function useStuckCopy() {
  const { t } = useTranslation();
  const { owner_name: owner } = useAppConfig();

  return (reason: StuckReason | null | undefined, fallbackBlurb?: string | null) => {
    const known = isKnownStuckReason(reason);
    const key: StuckReason = known ? reason : "unknown";
    return {
      title: t(`status.stuck.reasons.${key}.title`),
      // A reason code the frontend has not learned yet still has the backend's
      // own sentence attached; prefer that over the generic "something's wrong".
      blurb:
        reason && !known && fallbackBlurb
          ? fallbackBlurb
          : t(`status.stuck.reasons.${key}.blurb`, { owner }),
    };
  };
}

export function humanStuckDuration(seconds: number | null | undefined, lang: "el" | "en"): string | null {
  if (!seconds || !Number.isFinite(seconds) || seconds < 3600) return null;
  const hours = Math.floor(seconds / 3600);
  if (hours < 24) {
    if (lang === "el") return hours === 1 ? "1 ώρα" : `${hours} ώρες`;
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  const days = Math.floor(hours / 24);
  if (lang === "el") return days === 1 ? "1 μέρα" : `${days} μέρες`;
  return days === 1 ? "1 day" : `${days} days`;
}

export function StuckBadge({ className = "" }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <span className={`tag tag-amber ${className}`}>
      <AlertIcon className="h-3.5 w-3.5" />
      <span>{t("status.stuck.badge")}</span>
    </span>
  );
}

/**
 * The way out of a stuck download: an in-app report to the owner, which
 * arrives with the diagnostics already attached.
 */
export function ContactOwnerAction({
  summary,
  offline = false,
  tone = "filled",
  compact = false,
}: {
  summary: string;
  offline?: boolean;
  tone?: "filled" | "tinted";
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const { openReportIssue } = useReportIssue();
  const { owner_name: owner } = useAppConfig();
  const effectiveOffline = offline || Boolean(useOptionalAuth()?.offline);
  const buttonTone = tone === "tinted" ? "btn-tinted" : "btn-filled";
  const widthClass = compact ? "w-full sm:w-auto sm:shrink-0" : "w-full";

  return (
    <div className={`${compact ? "w-full sm:w-auto" : "w-full"} space-y-1.5`}>
      {effectiveOffline && (
        <p className="text-footnote text-label-2">{t("requests.offlineAction")}</p>
      )}
      <button
        type="button"
        disabled={effectiveOffline}
        onClick={() => openReportIssue({ initialSummary: summary })}
        className={`btn ${buttonTone} h-auto min-h-[44px] ${widthClass} whitespace-normal py-2.5 text-center`}
      >
        <SendIcon className="h-4 w-4 shrink-0" />
        <span>{t("status.stuck.reportInApp", { owner })}</span>
      </button>
    </div>
  );
}

/**
 * The reason block shown inside a download or request card.
 *
 * `detail` is only ever populated for admins by the API, so rendering it here
 * cannot leak a server path to a normal user.
 */
export function StuckReasonBlock({
  reason,
  message,
  stuckForSeconds,
  detail,
  summary,
  lang,
  hideActions = false,
  offline = false,
}: {
  reason: StuckReason | null | undefined;
  message?: string | null;
  stuckForSeconds?: number | null;
  detail?: string | null;
  summary: string;
  lang: "el" | "en";
  hideActions?: boolean;
  offline?: boolean;
}) {
  const { t } = useTranslation();
  const copy = useStuckCopy()(reason, message);
  const duration = humanStuckDuration(stuckForSeconds, lang);

  return (
    // A section of the card it sits in rather than a box inside a box: the
    // nesting cost the buttons the width their Greek labels need.
    <div className="mt-4 border-t border-sep pt-4">
      <div className="flex items-start gap-3">
        <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <p className="text-subhead font-semibold text-label">{copy.title}</p>
          <p className="mt-1 text-subhead text-label-2">{copy.blurb}</p>

          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-footnote">
            <span className="text-positive">{t("status.stuck.notYourFault")}</span>
            {duration && (
              <span className="text-label-2">{t("status.stuck.stuckFor", { time: duration })}</span>
            )}
          </div>

          {detail && (
            <details className="mt-2.5 text-footnote text-label-2">
              <summary className="hit-44 cursor-pointer select-none py-2">
                {t("status.stuck.technicalDetail")}
              </summary>
              <p className="mt-1 break-words font-mono text-caption text-label-3">{detail}</p>
            </details>
          )}

        </div>
      </div>

      {/* Full block width, not the text column: the Greek labels need it. */}
      {!hideActions && (
        <div className="mt-4">
          <ContactOwnerAction summary={summary} offline={offline} />
        </div>
      )}
    </div>
  );
}

/** Page-level heads-up, shown once above a list that contains stuck items. */
export function StuckBanner({
  count,
  summary,
  offline = false,
}: {
  count: number;
  summary: string;
  offline?: boolean;
}) {
  const { t } = useTranslation();
  const { owner_name: owner } = useAppConfig();

  if (count < 1) return null;

  return (
    <div
      role="status"
      className="mb-3 rounded-[18px] bg-surface px-4 py-3 ring-1 ring-inset ring-warning/20 animate-fade-down"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <span className="icon-tile tile-amber h-9 w-9 shrink-0 rounded-[11px]">
            <AlertIcon className="h-[18px] w-[18px] [stroke-width:2]" />
          </span>
          <div className="min-w-0">
            <h2 className="text-subhead font-semibold text-label">
              {t("status.stuck.bannerTitle", { count })}
            </h2>
            <p className="mt-0.5 text-footnote text-label-2">
              {t("status.stuck.bannerBlurb", { owner })}
            </p>
          </div>
        </div>
        <ContactOwnerAction summary={summary} offline={offline} tone="tinted" compact />
      </div>
    </div>
  );
}
