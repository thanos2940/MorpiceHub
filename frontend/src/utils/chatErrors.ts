/** Helpers for classifying chat action errors and formatting live cooldown error codes in Chat. */

import type { TFunction } from "i18next";

import {
  ApiError,
  NetworkError,
  RequestTimeoutError,
  resolveApiErrorCodeMessage,
  type ApiErrorTranslationNamespace,
  type ConfirmationKind,
} from "../api";

export type ChatActionErrorCode =
  | "unauthorized"
  | "request_timeout"
  | "offline"
  | "conversation_not_found"
  | "empty_message"
  | "invalid_image_payload"
  | "unsupported_image_type"
  | "image_too_large"
  | "subtitle_request_not_found"
  | "subtitle_request_forbidden"
  | "turn_not_found"
  | "rate_limited"
  | "assistant_unavailable"
  | "escalation_failed"
  | "assistant_error"
  | (string & {});

const NON_RETRYABLE_CHAT_ERROR_CODES: ReadonlySet<string> = new Set([
  "empty_message",
  "invalid_image_payload",
  "unsupported_image_type",
  "image_too_large",
  "subtitle_request_not_found",
  "subtitle_request_forbidden",
  "conversation_not_found",
]);

const STRUCTURED_CHAT_HTTP_ERROR_CODES: ReadonlySet<string> = new Set([
  ...NON_RETRYABLE_CHAT_ERROR_CODES,
  "turn_not_found",
]);

export function isNonRetryableChatErrorCode(code?: string): boolean {
  if (!code) return false;
  const base = code.split(":")[0];
  return NON_RETRYABLE_CHAT_ERROR_CODES.has(base);
}

export interface ClassifyChatActionErrorOptions {
  /** Fallback error code when the thrown error does not match a specific HTTP/transport case. */
  fallbackCode?: string;
  /** When true, HTTP 404 ApiErrors map to `"conversation_not_found"`. */
  conversationScoped?: boolean;
}

export function classifyChatActionError(
  err: unknown,
  options: ClassifyChatActionErrorOptions = {},
): ChatActionErrorCode {
  const { fallbackCode = "assistant_error", conversationScoped = false } = options;

  if (err instanceof RequestTimeoutError) {
    return "request_timeout";
  }
  if (err instanceof NetworkError) {
    return "offline";
  }
  if (err instanceof ApiError) {
    if (err.status === 401) {
      return "unauthorized";
    }
    if (err.status === 429) {
      if (
        typeof err.retryAfterSeconds === "number" &&
        Number.isFinite(err.retryAfterSeconds) &&
        err.retryAfterSeconds > 0
      ) {
        return `rate_limited:${Math.ceil(err.retryAfterSeconds)}`;
      }
      return "rate_limited";
    }
    if (
      err.status === 503 &&
      typeof err.retryAfterSeconds === "number" &&
      Number.isFinite(err.retryAfterSeconds) &&
      err.retryAfterSeconds > 0
    ) {
      return `assistant_unavailable:${Math.ceil(err.retryAfterSeconds)}`;
    }
    const structuredCode = err.errorCode?.trim();
    if (structuredCode && STRUCTURED_CHAT_HTTP_ERROR_CODES.has(structuredCode)) {
      return structuredCode;
    }
    if (conversationScoped && err.status === 404) {
      return "conversation_not_found";
    }
  }
  return fallbackCode;
}

const CONFIRMATION_ERROR_NAMESPACES: readonly ApiErrorTranslationNamespace[] = [
  "requests.errors",
  "subtitles.errors",
  "admin.errors",
];

export function getConfirmationErrorNamespaces(
  kind?: ConfirmationKind,
): ApiErrorTranslationNamespace[] {
  let primary: ApiErrorTranslationNamespace = "requests.errors";
  if (kind?.startsWith("admin_")) {
    primary = "admin.errors";
  } else if (kind === "request_subtitles" || kind === "fix_subtitle_timing") {
    primary = "subtitles.errors";
  }
  return [primary, ...CONFIRMATION_ERROR_NAMESPACES.filter((ns) => ns !== primary)];
}

/**
 * Resolve a structured `ApiError.errorCode` for a chat confirmation across
 * `admin.errors`, `requests.errors`, and `subtitles.errors` (prioritizing the
 * namespace matching `ConfirmationKind`), formatting the `Retry-After` variant
 * when `retryAfterSeconds` is positive. Never exposes raw `ApiError.detail`.
 */
export function resolveConfirmationApiErrorMessage(
  err: unknown,
  t: TFunction,
  kind?: ConfirmationKind,
): string | undefined {
  if (!(err instanceof ApiError)) return undefined;
  const errorCode = err.errorCode?.trim();
  if (!errorCode) return undefined;

  for (const namespace of getConfirmationErrorNamespaces(kind)) {
    const resolved = resolveApiErrorCodeMessage(
      errorCode,
      err.retryAfterSeconds,
      t,
      namespace,
      "",
    );
    if (resolved) {
      return resolved;
    }
  }
  return undefined;
}

export function parseCooldownSeconds(code?: string): number {
  if (!code) return 0;
  const [base, argument] = code.split(":");
  if (base === "rate_limited") {
    const parsed = Number(argument ?? 0);
    return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : 0;
  }
  if (base === "assistant_unavailable") {
    const parsed = argument != null && argument !== "" ? Number(argument) : 60;
    return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : 0;
  }
  if (base === "assistant_rate_limited") {
    const parsed = Number(argument ?? 0);
    return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : 0;
  }
  return 0;
}

export function isCooldownErrorCode(code?: string): boolean {
  if (!code) return false;
  const [base, argument] = code.split(":");
  if (
    base !== "rate_limited" &&
    base !== "assistant_unavailable" &&
    base !== "assistant_rate_limited"
  ) {
    return false;
  }
  if (argument != null && argument !== "") {
    const parsed = Number(argument);
    return Number.isFinite(parsed) && parsed > 0;
  }
  return parseCooldownSeconds(code) > 0;
}

export function formatCooldownDuration(seconds: number, language: string): string {
  const clamped = Math.max(0, Math.ceil(seconds));
  if (clamped >= 60) {
    const mins = Math.floor(clamped / 60);
    const secs = clamped % 60;
    return `${mins}:${String(secs).padStart(2, "0")}`;
  }
  const unit = language.toLowerCase().startsWith("el") ? "δ" : "s";
  return `${clamped}${unit}`;
}
