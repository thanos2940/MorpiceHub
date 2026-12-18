import type {
  SubtitleCandidate,
  SubtitleLookup,
  SubtitleRequestItem,
  SubtitleTarget,
} from "../api";
import { DEFAULT_TIMEOUT_MS, request, type GetRequestOptions } from "./core";

export function mySubtitles(options?: GetRequestOptions) {
  return request<{
    configured: boolean;
    language: string;
    requests: SubtitleRequestItem[];
  }>("/subtitles/me", undefined, DEFAULT_TIMEOUT_MS, options);
}

export function recentSubtitles(options?: GetRequestOptions) {
  return request<{ items: SubtitleCandidate[] }>(
    "/subtitles/recent",
    undefined,
    DEFAULT_TIMEOUT_MS,
    options,
  );
}

/** Finished requests not yet looked at — the Subtitles tab badge. */
export function unseenSubtitles(options?: GetRequestOptions) {
  return request<{ unseen: number }>("/subtitles/unseen", undefined, DEFAULT_TIMEOUT_MS, options);
}

export function searchSubtitleTitles(query: string, signal?: AbortSignal) {
  return request<{ candidates: SubtitleCandidate[] }>("/subtitles/search", {
    method: "POST",
    body: JSON.stringify({ query }),
    signal,
  });
}

// Omnisub may probe the video files over the network before answering.
export function lookupSubtitles(target: SubtitleTarget, signal?: AbortSignal) {
  return request<SubtitleLookup>(
    "/subtitles/lookup",
    { method: "POST", body: JSON.stringify(target), signal },
    60_000,
  );
}

// Syncs and probes the requested episodes before answering.
export function requestSubtitles(target: SubtitleTarget) {
  return request<{
    ok: boolean;
    duplicate: boolean;
    message: string;
    request: SubtitleRequestItem;
  }>("/subtitles/request", { method: "POST", body: JSON.stringify(target) }, 130_000);
}

export function cancelSubtitles(requestId: number) {
  return request<{
    ok: boolean;
    request: SubtitleRequestItem;
  }>(`/subtitles/${requestId}/cancel`, { method: "POST" });
}

export function escalateSubtitleRequest(requestId: number, message: string) {
  return request<{
    ok: boolean;
    delivered: boolean;
    escalation_id: number;
    message: string;
  }>(`/subtitles/${requestId}/escalate`, {
    method: "POST",
    body: JSON.stringify({ message }),
  });
}
