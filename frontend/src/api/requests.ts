import type {
  AutoSearchPayload,
  AutoSearchResult,
  LeavingSoonItem,
  RequestSearchCandidate,
  UserQuotaSummary,
  UserRequestItem,
} from "../api";
import { DEFAULT_TIMEOUT_MS, request, type GetRequestOptions } from "./core";

export function myRequests(options?: GetRequestOptions & { limit?: number; offset?: number }) {
  const { limit, offset, ...reqOptions } = options ?? {};
  const qs = new URLSearchParams();
  if (limit != null) qs.set("limit", String(limit));
  if (offset != null && offset > 0) qs.set("offset", String(offset));
  const suffix = qs.toString();
  const path = suffix ? `/requests/me?${suffix}` : "/requests/me";
  return request<{
    requests: UserRequestItem[];
    quota?: UserQuotaSummary | null;
    has_more?: boolean;
    degraded?: Record<string, string>;
  }>(
    path,
    undefined,
    DEFAULT_TIMEOUT_MS,
    Object.keys(reqOptions).length > 0 ? reqOptions : undefined,
  );
}

export function removeWatchlistItem(ratingKey: string, title?: string) {
  return request<{ ok: boolean; rating_key: string; quota?: UserQuotaSummary | null }>(
    "/requests/watchlist/remove",
    {
      method: "POST",
      body: JSON.stringify({ rating_key: ratingKey, title: title ?? null }),
    },
  );
}

export function leavingSoon(options?: GetRequestOptions) {
  return request<{
    configured: boolean;
    items: LeavingSoonItem[];
    degraded?: Record<string, string>;
  }>("/requests/leaving-soon", undefined, DEFAULT_TIMEOUT_MS, options);
}

export function rescueLeavingSoon(payload: {
  media_server_id: string;
  collection_id: number;
  title?: string | null;
}) {
  return request<{ ok: boolean; media_server_id: string; collection_id: number }>(
    "/requests/leaving-soon/rescue",
    { method: "POST", body: JSON.stringify(payload) },
  );
}

export function searchMedia(query: string, media_type?: string, signal?: AbortSignal) {
  return request<{
    candidates: RequestSearchCandidate[];
    degraded?: Record<string, string>;
  }>("/requests/search", {
    method: "POST",
    body: JSON.stringify({ query, media_type: media_type ?? null }),
    signal,
  });
}

export function createRequest(payload: {
  rating_key: string;
  title: string;
  media_type: string;
  year?: number | null;
  thumb?: string | null;
}) {
  return request<{
    ok: boolean;
    status?: string;
    reason_code?: string | null;
    message_key?: string | null;
    message?: string;
    request_id?: number;
    request?: UserRequestItem;
    arr_status?: AutoSearchResult | null;
    quota_exceeded?: boolean;
    limit_message?: string | null;
    quota?: UserQuotaSummary | null;
  }>("/requests/create", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function autoSearch(payload: AutoSearchPayload) {
  return request<AutoSearchResult>("/requests/auto-search", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function cancelRequest(requestId: string | number) {
  return request<{
    ok: boolean;
    id?: string;
    status: string;
    message_key?: string | null;
    message?: string;
  }>(`/requests/${requestId}/cancel`, {
    method: "POST",
  });
}
