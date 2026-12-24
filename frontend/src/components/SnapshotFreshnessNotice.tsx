import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { ClockIcon } from "./Icons";

/**
 * Format a localized snapshot freshness label such as
 * "Saved snapshot · Updated 12 min ago".
 */
export function formatSnapshotFreshness(
  savedAt: number | null | undefined,
  t: TFunction,
  now: number = Date.now(),
): string {
  if (typeof savedAt !== "number" || !Number.isFinite(savedAt)) {
    return t("common.snapshotSavedFallback");
  }
  const elapsedMs = Math.max(0, now - savedAt);
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) {
    return t("common.snapshotUpdatedJustNow");
  }
  if (minutes === 1) {
    return t("common.snapshotUpdatedMinute");
  }
  if (minutes < 60) {
    return t("common.snapshotUpdatedMinutes", { count: minutes });
  }
  const hours = Math.floor(minutes / 60);
  if (hours === 1) {
    return t("common.snapshotUpdatedHour");
  }
  return t("common.snapshotUpdatedHours", { count: hours });
}

export function SnapshotFreshnessNotice({
  savedAt,
  className = "",
}: {
  savedAt: number | null | undefined;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      className={`flex items-center gap-1.5 text-footnote text-label-2 tabular-nums ${className}`.trim()}
    >
      <ClockIcon className="h-3.5 w-3.5 shrink-0 text-label-3" />
      <span className="min-w-0 break-words">{formatSnapshotFreshness(savedAt, t)}</span>
    </div>
  );
}
