import type {
  DownloadTelemetry,
  IntegrationDiagnostic,
  PlaybackCheckupIssue,
  PlaybackSession,
  ServerLoad,
  UserEscalation,
} from "../api";
import {
  DEFAULT_TIMEOUT_MS,
  invalidateApiCache,
  request,
  type GetRequestOptions,
} from "./core";

export function serverStatus(options?: GetRequestOptions) {
  return request<ServerLoad>("/status", undefined, DEFAULT_TIMEOUT_MS, options);
}

export function myStatus(options?: GetRequestOptions) {
  return request<{ available: boolean; sessions: PlaybackSession[] }>(
    "/status/me",
    undefined,
    DEFAULT_TIMEOUT_MS,
    options,
  );
}

export function playbackCheckup(options?: GetRequestOptions) {
  return request<{ issue: PlaybackCheckupIssue | null }>(
    "/status/playback-checkup",
    undefined,
    DEFAULT_TIMEOUT_MS,
    options,
  );
}

export function myEscalations(options?: GetRequestOptions) {
  return request<{ escalations: UserEscalation[] }>(
    "/status/escalations/mine",
    undefined,
    DEFAULT_TIMEOUT_MS,
    options,
  );
}

export function downloads(options?: GetRequestOptions) {
  return request<DownloadTelemetry>("/status/downloads", undefined, DEFAULT_TIMEOUT_MS, options);
}

/** `force` re-probes every upstream server-side and bypasses the client cache. */
export function integrations(force = false, signal?: AbortSignal) {
  // A forced re-probe answers on its own URL; drop the plain entry too so
  // the next unforced read cannot hand back the pre-probe answer.
  if (force) invalidateApiCache(["/status/integrations"]);
  return request<Record<string, IntegrationDiagnostic>>(
    force ? "/status/integrations?force=true" : "/status/integrations",
    undefined,
    DEFAULT_TIMEOUT_MS,
    force || signal ? { force: force || undefined, signal } : undefined,
  );
}
