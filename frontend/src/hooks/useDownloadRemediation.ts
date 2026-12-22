import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { api, ApiError, resolveApiErrorCodeMessage, type DownloadItem } from "../api";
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
        await api.remediateDownload(buildDownloadRemediatePayload(item, action, cleanTitle));
        if (!mountedRef.current) return true;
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
        return true;
      } catch (err) {
        if (!mountedRef.current) return false;
        // Prefer the localized admin.errors.<error_code> copy over the raw English detail.
        const errorCode = err instanceof ApiError ? err.errorCode?.trim() || undefined : undefined;
        const detail =
          err instanceof ApiError && errorCode
            ? resolveApiErrorCodeMessage(
                errorCode,
                err.retryAfterSeconds,
                t,
                "admin.errors",
                resolveRemediationErrorDetail(err, t("common.error")),
              )
            : resolveRemediationErrorDetail(err, t("common.error"));
        if (options?.onError) {
          options.onError(detail);
        } else {
          onToastRef.current({
            id: `remediate-err-${Date.now()}`,
            type: "error",
            title: t("admin.ops.remediateFailedTitle"),
            message: cleanTitle,
            diagnostic: detail,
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
