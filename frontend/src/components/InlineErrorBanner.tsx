import { useTranslation } from "react-i18next";

import { AlertIcon, Spinner } from "./Icons";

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
      className={`banner-stack rounded-card bg-warning/[0.1] px-4 py-3 ring-1 ring-inset ring-warning/25${
        className ? ` ${className}` : ""
      }`}
    >
      <div className="banner-stack-body">
        <AlertIcon className="banner-stack-icon" />
        <span className="min-w-0 break-words">{message}</span>
      </div>
      <button
        type="button"
        disabled={retrying}
        aria-busy={retrying || undefined}
        onClick={onRetry}
        className="btn btn-sm btn-gray banner-stack-action"
      >
        {retrying && <Spinner className="h-3.5 w-3.5 shrink-0" />}
        {retryLabel ?? t("common.retry")}
      </button>
    </div>
  );
}
