import { ApiError, NetworkError, RequestTimeoutError } from "../api";

export const MAX_CONSECUTIVE_SERVER_ERRORS = 3;

export function isServerErrorStatus(status: number): boolean {
  return status >= 500 && status < 600;
}

export function isUnavailableLoginError(error: unknown): boolean {
  return (
    error instanceof NetworkError ||
    error instanceof RequestTimeoutError ||
    (error instanceof ApiError && isServerErrorStatus(error.status))
  );
}

export function classifyLoginError(error: unknown): "unavailable" | "failed" {
  return isUnavailableLoginError(error) ? "unavailable" : "failed";
}
