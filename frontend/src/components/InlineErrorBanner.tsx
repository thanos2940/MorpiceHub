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
      className={`flex flex-col items-stretch gap-3 rounded-card bg-warning/[0.1] px-4 py-3 ring-1 ring-inset ring-warning/25 sm:flex-row sm:items-center sm:justify-between${
        className ? ` ${className}` : ""
      }`}
    >
      <div className="flex min-w-0 items-start gap-2.5 text-subhead text-label sm:items-center">
        <AlertIcon className="mt-0.5 h-5 w-5 shrink-0 text-warning sm:mt-0" />
        <span className="min-w-0 break-words">{message}</span>
      </div>
      <button
        type="button"
        disabled={retrying}
        aria-busy={retrying || undefined}
        onClick={onRetry}
        className="btn btn-sm btn-gray shrink-0 w-full sm:w-auto min-h-[44px] sm:min-h-[34px]"
      >
        {retrying && <Spinner className="h-3.5 w-3.5 shrink-0" />}
        {retryLabel ?? t("common.retry")}
      </button>
    </div>
  );
}
