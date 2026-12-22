import { useTranslation } from "react-i18next";

import type { QuotaMeter } from "../api";
import { formatShortDate } from "../utils/dateFormat";
import { ProgressBar } from "./Motion";

export function progressToneClass(used: number, limit: number, exceeded: boolean): string {
  if (exceeded || used >= limit) return "hub-progress-danger";
  if (limit > 0 && used / limit >= 0.8) return "hub-progress-warn";
  return "hub-progress-ok";
}

export function QuotaMeterRow({
  label,
  meter,
  variant = "inline",
  lang,
}: {
  label: string;
  meter: QuotaMeter | null;
  variant?: "inline" | "card";
  lang?: "el" | "en";
}) {
  const { t, i18n } = useTranslation();

  if (!meter) {
    if (variant === "card") {
      return (
        <div className="rounded-[12px] bg-surface-2 px-3 py-2.5 text-footnote text-label-3">
          {label}: —
        </div>
      );
    }
    return null;
  }

  const resolvedLang = lang ?? (i18n.language === "el" ? "el" : "en");
  const resetText = variant === "inline" ? formatShortDate(meter.reset_date, resolvedLang) : null;
  const hasLimit = meter.limit != null && meter.limit > 0;
  const hasCap = meter.watchlist_cap != null && meter.watchlist_cap > 0;

  const progressBar = hasLimit && meter.limit != null && (
    <ProgressBar
      toneClass={progressToneClass(
        meter.used,
        meter.limit,
        meter.exceeded || meter.watchlist_cap_exceeded,
      )}
      value={Math.min(meter.used, meter.limit)}
      max={meter.limit}
      aria-label={`${label}: ${meter.used} / ${meter.limit}`}
    />
  );

  if (variant === "card") {
    return (
      <div className="space-y-1.5 rounded-[12px] bg-surface-2 px-3 py-2.5">
        <div className="flex items-center justify-between gap-2 text-footnote">
          <span className="font-medium text-label">{label}</span>
          <span className="tabular-nums text-label-2">
            {hasLimit
              ? t("chat.widgets.quotaCount", { used: meter.used, limit: meter.limit })
              : t("chat.widgets.quotaUsedUnlimited", { used: meter.used })}
          </span>
        </div>
        {progressBar}
        {hasCap && meter.watchlist_usage != null && (
          <p className="text-caption text-label-3 tabular-nums">
            {t("chat.widgets.watchlistCapCount", {
              used: meter.watchlist_usage,
              limit: meter.watchlist_cap,
            })}
          </p>
        )}
      </div>
    );
  }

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

      {progressBar}
    </div>
  );
}
