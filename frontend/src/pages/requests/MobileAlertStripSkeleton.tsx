import { useTranslation } from "react-i18next";

export type MobileAlertStripSkeletonVariant =
  | "stuck"
  | "stuck-with-quota"
  | "quota"
  | "quota-exceeded";

/**
 * Mobile-only (`sm:hidden`) placeholder reserving the height of
 * MobileRequestsAlertStrip on `/requests` when cached or prior session state
 * indicates active quota or stuck alerts.
 */
export function MobileAlertStripSkeleton({
  variant = "stuck",
}: {
  variant?: MobileAlertStripSkeletonVariant;
}) {
  const { t } = useTranslation();
  const isStuck = variant === "stuck" || variant === "stuck-with-quota";
  const hasAmberRing = isStuck || variant === "quota-exceeded";

  if (!isStuck) {
    return (
      <section
        role="status"
        aria-label={t("common.loading")}
        className={`mb-4 flex items-center overflow-hidden rounded-card bg-surface sm:hidden ${
          hasAmberRing
            ? "min-h-[76px] ring-1 ring-inset ring-warning/25 min-[400px]:min-h-[58px]"
            : "min-h-[58px]"
        }`}
      >
        <div className="flex min-h-[44px] w-full items-center justify-between gap-2.5 px-3.5 py-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            {variant === "quota-exceeded" && (
              <div className="skeleton h-8 w-8 shrink-0 rounded-[9px]" />
            )}
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="skeleton h-4 w-36 max-w-full" />
              <div className="skeleton h-3 w-28 max-w-full" />
            </div>
          </div>
          <div className="skeleton h-4 w-4 shrink-0 rounded" />
        </div>
      </section>
    );
  }

  return (
    <section
      role="status"
      aria-label={t("common.loading")}
      className={`mb-3 flex items-center overflow-hidden rounded-[18px] bg-surface ring-1 ring-inset ring-warning/20 sm:hidden ${
        variant === "stuck-with-quota" ? "min-h-[64px]" : "min-h-[54px]"
      }`}
    >
      <div className="flex min-h-[44px] w-full items-center justify-between gap-2.5 px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <div className="skeleton h-2 w-2 shrink-0 rounded-full" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="skeleton h-4 w-36 max-w-full" />
            {variant === "stuck-with-quota" && (
              <div className="skeleton h-3 w-28 max-w-full" />
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <div className="skeleton h-5 w-16 rounded-full" />
          <div className="skeleton h-4 w-4 rounded" />
        </div>
      </div>
    </section>
  );
}
