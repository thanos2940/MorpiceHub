import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { api, NetworkError, RequestTimeoutError, type DownloadItem } from "../api";
import type { ToastData } from "../components/Toast";
import { resolveAdminError } from "../utils/adminLocalization";
import {
  buildDownloadRemediatePayload,
  canBlocklistDownload,
  canResumeDownload,
  getDownloadActionKey,
  getDownloadItemKey,
  type DownloadRemediationAction,
} from "../utils/downloadRemediation";
import { getCleanMediaTitle } from "../utils/media";

export {
  buildDownloadRemediatePayload,
  canBlocklistDownload,
  canResumeDownload,
  getDownloadActionKey,
  getDownloadItemKey,
  type DownloadRemediationAction,
};

export interface UseDownloadRemediationOptions {
  onToast: (toast: ToastData | null) => void;
  onRefresh?: () => Promise<unknown> | void;
}

export interface RemediateOptions {
  onError?: (message: string) => void;
}

export interface UseDownloadRemediationResult {
  busyActions: Record<string, boolean>;
  /** Resolves true on success. Pass `onError` to surface failures inline instead of as a toast. */
  remediate: (
    item: DownloadItem,
    action: DownloadRemediationAction,
    options?: RemediateOptions,
  ) => Promise<boolean>;
  isActionBusy: (
    item: Pick<DownloadItem, "hash" | "name">,
    action: DownloadRemediationAction,
  ) => boolean;
  isItemBusy: (item: Pick<DownloadItem, "hash" | "name">) => boolean;
}

export function useDownloadRemediation({
  onToast,
  onRefresh,
}: UseDownloadRemediationOptions): UseDownloadRemediationResult {
  const { t } = useTranslation();
  const [busyActions, setBusyActions] = useState<Record<string, boolean>>({});

  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const remediate = useCallback(
    async (
      item: DownloadItem,
      action: DownloadRemediationAction,
      options?: RemediateOptions,
    ): Promise<boolean> => {
      const cleanTitle = getCleanMediaTitle(item);
      const actionKey = getDownloadActionKey(item, action);
      setBusyActions((prev) => ({ ...prev, [actionKey]: true }));
      onToastRef.current(null);
      try {
        const res = await api.remediateDownload(
          buildDownloadRemediatePayload(item, action, cleanTitle),
        );
        if (!mountedRef.current) return true;
        const blocklistPartial =
          action === "blocklist_and_research" && res?.searched === false;
        onToastRef.current({
          id: `remediate-${Date.now()}`,
          type: blocklistPartial ? "warning" : "success",
          title:
            action === "blocklist_and_research"
              ? blocklistPartial
                ? t("admin.ops.blocklistPartialTitle")
                : t("admin.ops.blocklistSuccessTitle")
              : t("admin.ops.resumeSuccessTitle"),
          message: blocklistPartial
            ? t("admin.ops.blocklistPartialMessage", { title: cleanTitle })
            : cleanTitle,
        });
        await onRefreshRef.current?.();
        return true;
      } catch (err) {
        if (!mountedRef.current) return false;
        const genericError = t("common.error");
        const resolved = resolveAdminError(err, t, genericError);
        if (options?.onError) {
          options.onError(resolved.message);
        } else {
          onToastRef.current({
            id: `remediate-err-${Date.now()}`,
            type: "error",
            title: t("admin.ops.remediateFailedTitle"),
            // Name the title, and say why when the reason is known (a breaker
            // cooldown, an unreachable service) rather than only in diagnostics.
            message:
              err instanceof NetworkError || err instanceof RequestTimeoutError
                ? resolved.message
                : resolved.message === genericError
                  ? cleanTitle
                  : `${cleanTitle}: ${resolved.message}`,
            diagnostic: resolved.diagnostic,
          });
        }
        return false;
      } finally {
        if (mountedRef.current) {
          setBusyActions((prev) => {
            if (!prev[actionKey]) return prev;
            const next = { ...prev };
            delete next[actionKey];
            return next;
          });
        }
      }
    },
    [t],
  );

  const isActionBusy = useCallback(
    (item: Pick<DownloadItem, "hash" | "name">, action: DownloadRemediationAction) =>
      Boolean(busyActions[getDownloadActionKey(item, action)]),
    [busyActions],
  );

  const isItemBusy = useCallback(
    (item: Pick<DownloadItem, "hash" | "name">) =>
      Boolean(busyActions[getDownloadActionKey(item, "blocklist_and_research")]) ||
      Boolean(busyActions[getDownloadActionKey(item, "resume_torrent")]),
    [busyActions],
  );

  return {
    busyActions,
    remediate,
    isActionBusy,
    isItemBusy,
  };
}
