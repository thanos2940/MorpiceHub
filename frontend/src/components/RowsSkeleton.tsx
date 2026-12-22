import { useTranslation } from "react-i18next";

/**
 * Loading placeholders shaped like what is coming. A spinner says "wait";
 * a skeleton says "this is where your list will be", and nothing jumps when
 * the data lands.
 */
export function RowsSkeleton({
  count = 4,
  decorative = false,
}: {
  count?: number;
  /** Omit role="status" when already wrapped in an outer status shell. */
  decorative?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      role={decorative ? undefined : "status"}
      aria-label={decorative ? undefined : t("common.loading")}
      aria-hidden={decorative ? "true" : undefined}
      className="group-list"
    >
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="row">
          <div className="min-w-0 flex-1 space-y-2 py-1">
            <div className="skeleton h-4 w-2/3" />
            <div className="skeleton h-3 w-1/3" />
          </div>
          <div className="skeleton h-6 w-16 rounded-full" />
        </div>
      ))}
    </div>
  );
}
