import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { EmptyState } from "./EmptyState";
import { AlertIcon, WrenchIcon } from "./Icons";
import { InlineErrorBanner } from "./InlineErrorBanner";

export type ServiceNoticeKind = "maintenance" | "degraded";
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
  onRetry,
  retryLabel,
  retrying = false,
  secondaryAction,
  framed = true,
  className = "",
}: ServiceStatusNoticeProps) {
  const { t } = useTranslation();
  const isMaintenance = kind === "maintenance";

  if (variant === "banner") {
    if (!isMaintenance && onRetry) {
      return (
        <InlineErrorBanner
          message={message}
          onRetry={onRetry}
          retryLabel={retryLabel}
          retrying={retrying}
          className={className}
        />
      );
    }

    return (
      <div
        role={isMaintenance ? "status" : "alert"}
        className={`flex flex-col items-stretch gap-3 rounded-card px-4 py-3 ring-1 ring-inset sm:flex-row sm:items-center sm:justify-between ${
          isMaintenance
            ? "bg-warning/[0.08] ring-warning/20"
            : "bg-warning/[0.1] ring-warning/25"
        }${className ? ` ${className}` : ""}`}
      >
        <div className="flex min-w-0 items-start gap-2.5 text-subhead text-label sm:items-center">
          {isMaintenance ? (
            <WrenchIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning sm:mt-0" />
          ) : (
            <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning sm:mt-0" />
          )}
          <span className="min-w-0 break-words">{message}</span>
        </div>
        {onRetry && (
          <button
            type="button"
            disabled={retrying}
            onClick={onRetry}
            className="btn btn-sm btn-gray shrink-0 w-full sm:w-auto"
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
        icon={
          isMaintenance ? (
            <WrenchIcon className="h-7 w-7" />
          ) : (
            <AlertIcon className="h-7 w-7" />
          )
        }
        title={title ?? message}
        blurb={title ? message : undefined}
        action={action}
        className={className}
      />
    </div>
  );
}
