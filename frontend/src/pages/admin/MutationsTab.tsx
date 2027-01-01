import { useTranslation } from "react-i18next";

import { api, type SharedMutationItem } from "../../api";
import { EmptyState } from "../../components/EmptyState";
import { HistoryIcon, Spinner } from "../../components/Icons";
import type { ToastData } from "../../components/Toast";
import type { OfflineActionGuard } from "../../hooks/useOfflineActionGuard";
import { usePerKeyBusy } from "./adminFormatters";
import { formatMutationTitle, resolveAdminError } from "../../utils/adminLocalization";
import { formatDateTime } from "./adminFormatters";
import { guardedActionProps } from "./adminFormatters";
import type { PendingAdminConfirm } from "./types";

export interface MutationsTabProps {
  mutations: SharedMutationItem[];
  lang: "el" | "en";
  offlineGuard?: OfflineActionGuard;
  onRequestConfirm: (confirm: PendingAdminConfirm) => void;
  onToast: (toast: ToastData | null) => void;
  onReloadMutations: () => Promise<void>;
}

export default function MutationsTab({
  mutations,
  lang,
  offlineGuard,
  onRequestConfirm,
  onToast,
  onReloadMutations,
}: MutationsTabProps) {
  const { t } = useTranslation();
  const { isBusy, runWithKey } = usePerKeyBusy();

  const handleRevertMutation = async (
    item: SharedMutationItem,
    onError?: (message: string) => void,
  ): Promise<boolean> => {
    const reverted = await runWithKey(item.id, async () => {
      onToast(null);
      try {
        await api.revertSharedMutation(item.id);
        onToast({
          id: `rev-${Date.now()}-${item.id}`,
          type: "success",
          title: t("admin.ops.revertedToast"),
          message: item.title,
        });
        await onReloadMutations();
        return true;
      } catch (err) {
        const resolved = resolveAdminError(err, t, t("admin.ops.revertFailed"));
        if (onError) {
          onError(resolved.message);
        } else {
          onToast({
            id: `rev-err-${Date.now()}-${item.id}`,
            type: "error",
            title: t("common.error"),
            message: resolved.message,
            diagnostic: resolved.diagnostic,
          });
        }
        return false;
      }
    });
    return reverted ?? false;
  };

  return (
    <div className="space-y-3">
      {mutations.length === 0 ? (
        <EmptyState
          framed
          icon={<HistoryIcon className="h-7 w-7" />}
          title={t("admin.ops.noMutations")}
          blurb={t("admin.ops.noMutationsBlurb")}
        />
      ) : (
        mutations.map((item) => {
          const isTiming = item.kind === "subtitle_timing";
          const canRevert = isTiming && !item.reverted_at;
          const detail = (item.detail && typeof item.detail === "object"
            ? item.detail
            : {}) as Record<string, unknown>;
          const offsetMs =
            typeof detail.offset_ms === "number"
              ? detail.offset_ms
              : typeof detail.amount_ms === "number"
                ? detail.amount_ms
                : null;
          const mutationTitle = formatMutationTitle(item, t);
          return (
            <article key={item.id} className="rounded-card bg-surface p-4 sm:p-5">
              <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                <div className="w-full min-w-0 flex-1 sm:w-auto">
                  <h2 className="whitespace-normal break-words text-body font-semibold text-label">
                    {mutationTitle}
                  </h2>
                  <p className="mt-0.5 whitespace-normal break-words text-footnote text-label-2">
                    {item.username} · {formatDateTime(item.created_at, lang)}
                  </p>
                </div>
                <span
                  className={`tag tag-wrap shrink-0 ${
                    item.reverted_at
                      ? "tag-gray"
                      : isTiming
                        ? "tag-orange"
                        : "tag-blue"
                  }`}
                >
                  {t(`admin.ops.mutationKind.${item.kind}`, { defaultValue: item.kind })}
                </span>
              </div>

              {offsetMs != null && (
                <p className="mt-2 font-mono text-footnote text-label-2">
                  {t("admin.ops.timingOffset", {
                    offset: offsetMs > 0 ? `+${offsetMs}` : `${offsetMs}`,
                  })}
                </p>
              )}

              {item.reverted_at ? (
                <p className="mt-2 text-footnote text-label-3">
                  {t("admin.ops.revertedMeta", {
                    user: item.reverted_by_username || t("account.owner"),
                    date: formatDateTime(item.reverted_at, lang),
                  })}
                </p>
              ) : (
                canRevert && (
                  <div className="mt-3 border-t border-sep pt-3">
                    <button
                      type="button"
                      {...guardedActionProps(offlineGuard, isBusy(item.id))}
                      onClick={() => {
                        onRequestConfirm({
                          kind: "revert_mutation",
                          item,
                          onConfirm: (onError) => handleRevertMutation(item, onError),
                        });
                      }}
                      aria-label={`${t("admin.ops.revertTiming")} — ${mutationTitle}`}
                      className="btn btn-sm btn-tinted gap-1.5"
                    >
                      {isBusy(item.id) && <Spinner className="h-3.5 w-3.5" />}
                      <span>{t("admin.ops.revertTiming")}</span>
                    </button>
                  </div>
                )
              )}
            </article>
          );
        })
      )}
    </div>
  );
}
