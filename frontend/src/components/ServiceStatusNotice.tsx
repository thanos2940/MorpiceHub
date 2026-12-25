import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import {
  resolveStatusBanner,
  type ResolvedStatusBanner,
  type ServiceNoticeKind,
} from "../utils/maintenanceDegraded";
import { EmptyState } from "./EmptyState";
import { AlertIcon, WrenchIcon } from "./Icons";

export { resolveStatusBanner, type ResolvedStatusBanner, type ServiceNoticeKind };
export type ServiceNoticePrecedence = "error" | "maintenance" | "degraded" | "empty";

/**
 * Resolve empty-state precedence consistently across user pages:
 * explicit request/network error > maintenance mode > partial outage/degraded > empty.
 */
export function resolveEmptyStatePrecedence(params: {
  hasError?: boolean;
  maintenance?: readonly string[] | boolean | null;
  degraded?: Record<string, string> | null;
}): ServiceNoticePrecedence {
  if (params.hasError) return "error";
  const hasMaintenance =
    typeof params.maintenance === "boolean"
      ? params.maintenance
      : Boolean(params.maintenance && params.maintenance.length > 0);
  if (hasMaintenance) return "maintenance";
  if (params.degraded && Object.keys(params.degraded).length > 0) return "degraded";
  return "empty";
}

export interface ServiceStatusNoticeProps {
  kind: ServiceNoticeKind;
  variant: "banner" | "empty";
  title?: string;
  message: string;
  submessage?: string;
  onRetry?: () => void;
  retryLabel?: string;
  retrying?: boolean;
  secondaryAction?: ReactNode;
  framed?: boolean;
  className?: string;
}

export function ServiceStatusNotice({
  kind,
  variant,
  title,
  message,
  submessage,
  onRetry,
  retryLabel,
  retrying = false,
  secondaryAction,
  framed = true,
  className = "",
}: ServiceStatusNoticeProps) {
  const { t } = useTranslation();
  const isMaintenance = kind === "maintenance";
  const StatusIcon = isMaintenance ? WrenchIcon : AlertIcon;
  const BannerIcon = kind === "maintenance" || kind === "mixed" ? WrenchIcon : AlertIcon;

  if (variant === "banner") {
    return (
      <div
        role={isMaintenance ? "status" : "alert"}
        className={`status-banner ${
          isMaintenance
            ? "bg-warning/[0.08] ring-warning/20"
            : "bg-warning/[0.1] ring-warning/25"
        }${className ? ` ${className}` : ""}`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span aria-hidden="true" className="status-banner-icon">
            <BannerIcon className="h-4 w-4 text-warning" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="status-banner-msg">{message}</p>
            {submessage && <p className="status-banner-sub">{submessage}</p>}
          </div>
        </div>
        {onRetry && (
          <button
            type="button"
            disabled={retrying}
            onClick={onRetry}
            className="status-banner-retry"
          >
            {retryLabel ?? t("common.retry")}
          </button>
        )}
      </div>
    );
  }

  const retryButton = onRetry ? (
    <button
      type="button"
      disabled={retrying}
      onClick={onRetry}
      className="btn btn-gray"
    >
      {retryLabel ?? t("common.retry")}
    </button>
  ) : null;

  const action =
    retryButton && secondaryAction ? (
      <div className="flex flex-wrap items-center justify-center gap-2">
        {retryButton}
        {secondaryAction}
      </div>
    ) : (
      retryButton ?? secondaryAction
    );

  return (
    <div role={isMaintenance ? "status" : "alert"}>
      <EmptyState
        framed={framed}
        tone="amber"
        icon={<StatusIcon className="h-7 w-7" />}
        title={title ?? message}
        blurb={title ? message : undefined}
        action={action}
        className={className}
      />
    </div>
  );
}
