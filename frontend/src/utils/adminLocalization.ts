import type { TFunction } from "i18next";

import {
  ApiError,
  NetworkError,
  RequestTimeoutError,
  resolveApiErrorCodeMessage,
  type IntegrationDiagnostic,
  type PlexLibrariesError,
  type SharedMutationItem,
} from "../api";
import type { ToastDiagnostic } from "../components/Toast";
import { formatIntegrationName } from "./maintenanceDegraded";

export interface ResolvedAdminError {
  message: string;
  diagnostic?: ToastDiagnostic;
}

/**
 * Resolve an Admin API or network failure into a localized primary message,
 * keeping raw backend error strings isolated inside `diagnostic`.
 */
export function resolveAdminError(
  err: unknown,
  t: TFunction,
  fallback: string,
): ResolvedAdminError {
  if (err instanceof RequestTimeoutError) {
    return { message: t("common.requestTimeout") };
  }

  if (err instanceof NetworkError) {
    return { message: t("common.offline") };
  }

  if (err instanceof ApiError) {
    const rawDetail =
      typeof err.detail === "string" && err.detail.trim() ? err.detail.trim() : undefined;
    const errorCode = err.errorCode?.trim() || undefined;
    const message = errorCode
      ? resolveApiErrorCodeMessage(
          errorCode,
          err.retryAfterSeconds,
          t,
          "admin.errors",
          fallback,
        )
      : fallback;
    const code = errorCode ?? err.status;
    return {
      message,
      diagnostic: code || rawDetail ? { code, detail: rawDetail } : undefined,
    };
  }

  if (err instanceof Error) {
    const rawDetail =
      err.message && err.message !== "network_unavailable" ? err.message.trim() : undefined;
    return {
      message: fallback,
      diagnostic: rawDetail ? { detail: rawDetail } : undefined,
    };
  }

  return { message: fallback };
}

/**
 * Resolve a partial `libraries_error` payload returned by `GET /api/admin/plex/libraries`
 * into a localized primary message, keeping raw backend detail inside `diagnostic`.
 */
export function resolvePlexLibrariesError(
  error: PlexLibrariesError,
  t: TFunction,
): ResolvedAdminError {
  const fallback = t("admin.errors.plex_libraries_failed");
  const errorCode = error.error_code?.trim() || undefined;
  const rawDetail =
    typeof error.detail === "string" && error.detail.trim() ? error.detail.trim() : undefined;
  const retryAfterSeconds =
    typeof error.retry_after === "number" &&
    Number.isFinite(error.retry_after) &&
    error.retry_after >= 0
      ? Math.floor(error.retry_after)
      : undefined;
  const message = errorCode
    ? resolveApiErrorCodeMessage(errorCode, retryAfterSeconds, t, "admin.errors", fallback)
    : fallback;
  return {
    message,
    diagnostic: errorCode || rawDetail ? { code: errorCode, detail: rawDetail } : undefined,
  };
}

/**
 * Resolve an integration health probe result into localized primary copy,
 * keeping raw upstream error text isolated inside `diagnostic` (and omitting
 * redundant English maintenance boilerplate when in maintenance mode).
 */
export function resolveProbeError(
  state: Pick<IntegrationDiagnostic, "maintenance" | "error_code" | "status_code" | "error">,
  t: TFunction,
): ResolvedAdminError {
  const inMaintenance = Boolean(state.maintenance) || state.error_code === "maintenance_mode";
  const rawError = typeof state.error === "string" && state.error.trim() ? state.error.trim() : undefined;

  if (inMaintenance) {
    return {
      message: t("admin.integrationDiag.errors.maintenance_mode"),
      diagnostic: undefined,
    };
  }

  let message: string;
  if (state.error_code === "circuit_breaker_open") {
    message = t("admin.integrationDiag.errors.circuit_breaker_open");
  } else if (state.error_code === "http_error") {
    message =
      state.status_code != null
        ? t("admin.integrationDiag.errors.http_error_status", { code: state.status_code })
        : t("admin.integrationDiag.errors.http_error");
  } else if (state.error_code) {
    message = t(`admin.integrationDiag.errors.${state.error_code}`, {
      defaultValue: t("admin.integrationDiag.errors.unreachable"),
    });
  } else if (state.status_code != null) {
    message = t("admin.integrationDiag.errors.http_error_status", { code: state.status_code });
  } else {
    message = t("admin.integrationDiag.errors.unreachable");
  }

  const code = state.error_code ?? state.status_code ?? undefined;
  return {
    message,
    diagnostic: code || rawError ? { code, detail: rawError } : undefined,
  };
}

/**
 * Format a SharedMutationAudit title in the active locale.
 * Legacy `integration_maintenance` rows store `detail.service` and
 * `detail.maintenance` in `detail_json`, allowing localized rendering without
 * backfilling historical database rows.
 */
export function formatMutationTitle(
  item: Pick<SharedMutationItem, "kind" | "title" | "detail">,
  t: TFunction,
): string {
  if (item.kind === "integration_maintenance") {
    const detail =
      item.detail && typeof item.detail === "object"
        ? (item.detail as Record<string, unknown>)
        : null;
    const rawService =
      typeof detail?.service === "string" && detail.service.trim()
        ? detail.service.trim()
        : null;
    const maintenance = typeof detail?.maintenance === "boolean" ? detail.maintenance : null;
    if (rawService && maintenance !== null) {
      const service = formatIntegrationName(rawService);
      return maintenance
        ? t("admin.ops.maintenanceEnabledTitle", { service })
        : t("admin.ops.maintenanceDisabledTitle", { service });
    }
  }
  return item.title;
}
