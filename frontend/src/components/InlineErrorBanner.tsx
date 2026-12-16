import { useTranslation } from "react-i18next";

import { AlertIcon } from "./Icons";

export interface InlineErrorBannerProps {
  message: string;
  onRetry: () => void;
  retryLabel?: string;
  retrying?: boolean;
  className?: string;
}

export function InlineErrorBanner({
  message,
  onRetry,
  retryLabel,
  retrying = false,
  className = "",
}: InlineErrorBannerProps) {
  const { t } = useTranslation();

  return (
    <div
      role="alert"
      className={`flex items-center justify-between gap-3 rounded-card bg-warning/[0.1] px-4 py-3 ring-1 ring-inset ring-warning/25${
        className ? ` ${className}` : ""
      }`}
    >
      <div className="flex min-w-0 items-center gap-2.5 text-subhead text-label">
        <AlertIcon className="h-5 w-5 shrink-0 text-warning" />
        <span className="min-w-0 break-words">{message}</span>
      </div>
      <button
        type="button"
        disabled={retrying}
        onClick={onRetry}
        className="btn btn-sm btn-gray shrink-0"
      >
        {retryLabel ?? t("common.retry")}
      </button>
    </div>
  );
}
