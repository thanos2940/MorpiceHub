import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { api, ApiError, type DownloadItem } from "../api";
import type { ToastData } from "../components/Toast";
import {
  buildDownloadRemediatePayload,
  canBlocklistDownload,
  canResumeDownload,
  getDownloadActionKey,
  getDownloadItemKey,
  resolveRemediationErrorDetail,
  type DownloadRemediationAction,
} from "../utils/downloadRemediation";
import { getCleanMediaTitle } from "../utils/media";

export {
  buildDownloadRemediatePayload,
  canBlocklistDownload,
  canResumeDownload,
  getDownloadActionKey,
  getDownloadItemKey,
  resolveRemediationErrorDetail,
  type DownloadRemediationAction,
};

export interface UseDownloadRemediationOptions {
  onToast: (toast: ToastData | null) => void;
  onRefresh?: () => Promise<unknown> | void;
}

export interface UseDownloadRemediationResult {
  busyActions: Record<string, boolean>;
  remediate: (item: DownloadItem, action: DownloadRemediationAction) => Promise<void>;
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
    async (item: DownloadItem, action: DownloadRemediationAction) => {
      const cleanTitle = getCleanMediaTitle(item);
      const actionKey = getDownloadActionKey(item, action);
      setBusyActions((prev) => ({ ...prev, [actionKey]: true }));
      onToastRef.current(null);
      try {
        await api.remediateDownload(buildDownloadRemediatePayload(item, action, cleanTitle));
        if (!mountedRef.current) return;
        onToastRef.current({
          id: `remediate-${Date.now()}`,
          type: "success",
          title:
            action === "blocklist_and_research"
              ? t("admin.ops.blocklistSuccessTitle")
              : t("admin.ops.resumeSuccessTitle"),
          message: cleanTitle,
        });
        await onRefreshRef.current?.();
      } catch (err) {
        if (!mountedRef.current) return;
        onToastRef.current({
          id: `remediate-err-${Date.now()}`,
          type: "error",
          title: t("admin.ops.remediateFailedTitle"),
          message: cleanTitle,
          // Prefer the localized admin.errors.<error_code> copy over the raw English detail.
          diagnostic:
            err instanceof ApiError && err.errorCode
              ? t(`admin.errors.${err.errorCode}`, {
                  defaultValue: resolveRemediationErrorDetail(err, t("common.error")),
                })
              : resolveRemediationErrorDetail(err, t("common.error")),
        });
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
