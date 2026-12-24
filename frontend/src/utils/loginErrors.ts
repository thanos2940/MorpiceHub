import { ApiError, NetworkError, RequestTimeoutError } from "../api";

export const MAX_CONSECUTIVE_SERVER_ERRORS = 3;

export type LoginErrorPhase = "maintenance" | "offline" | "unavailable" | "failed";

export function isServerErrorStatus(status: number): boolean {
  return status >= 500 && status < 600;
}

export function isMaintenanceLoginError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 503 &&
    error.errorCode === "service_in_maintenance"
  );
}

export function isTemporarilyUnavailableLoginError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 503 &&
    error.errorCode === "service_temporarily_unavailable"
  );
}

export function isImmediateStopLoginError(error: unknown): boolean {
  return isMaintenanceLoginError(error) || isTemporarilyUnavailableLoginError(error);
}

export function getLoginRetryAfterSeconds(error: unknown): number | null {
  if (!isTemporarilyUnavailableLoginError(error)) return null;
  const retryAfter = (error as ApiError).retryAfterSeconds;
  if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.floor(retryAfter);
  }
  return null;
}

export function isOfflineLoginError(error: unknown): boolean {
  return error instanceof NetworkError;
}

export function isUnavailableLoginError(error: unknown): boolean {
  return (
    error instanceof RequestTimeoutError ||
    (error instanceof ApiError && isServerErrorStatus(error.status))
  );
}

export function classifyLoginError(error: unknown): LoginErrorPhase {
  if (isMaintenanceLoginError(error)) return "maintenance";
  if (isOfflineLoginError(error)) return "offline";
  return isUnavailableLoginError(error) ? "unavailable" : "failed";
}
