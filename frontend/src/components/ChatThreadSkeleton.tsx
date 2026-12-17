import { useTranslation } from "react-i18next";

/**
 * Alternating user/assistant message bubbles while a past Chat conversation loads.
 */
export function ChatThreadSkeleton() {
  const { t } = useTranslation();
  return (
    <div role="status" aria-label={t("common.loading")} className="space-y-6 pb-2 pt-3">
      <div className="flex justify-end">
        <div className="skeleton h-11 w-3/5 max-w-[260px] rounded-[22px] rounded-br-[8px]" />
      </div>

      <div className="min-w-0 space-y-2.5">
        <div className="skeleton h-6 w-32 rounded-full" />
        <div className="skeleton h-4 w-11/12" />
        <div className="skeleton h-4 w-5/6" />
        <div className="skeleton h-4 w-2/3" />
      </div>

      <div className="flex justify-end">
        <div className="skeleton h-11 w-1/2 max-w-[220px] rounded-[22px] rounded-br-[8px]" />
      </div>

      <div className="min-w-0 space-y-2.5">
        <div className="skeleton h-4 w-full" />
        <div className="skeleton h-4 w-4/5" />
        <div className="skeleton h-4 w-3/5" />
      </div>
    </div>
  );
}
