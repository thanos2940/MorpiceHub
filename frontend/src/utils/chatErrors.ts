/** Helpers for classifying chat action errors and formatting live cooldown error codes in Chat. */

import { ApiError, NetworkError, RequestTimeoutError } from "../api";

export type ChatActionErrorCode =
  | "unauthorized"
  | "request_timeout"
  | "offline"
  | "conversation_not_found"
  | "escalation_failed"
  | "assistant_error"
  | (string & {});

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
    if (conversationScoped && err.status === 404) {
      return "conversation_not_found";
    }
  }
  return fallbackCode;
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
  return 0;
}

export function isCooldownErrorCode(code?: string): boolean {
  if (!code) return false;
  const base = code.split(":")[0];
  return base === "rate_limited" || base === "assistant_unavailable";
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
