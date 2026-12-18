import type { ChatOption, ChatWidget, PersistedConfirmation } from "../api";
import { DEFAULT_TIMEOUT_MS, request, type GetRequestOptions } from "./core";

export function conversations(options?: GetRequestOptions) {
  return request<{ conversations: { id: number; title: string; updated_at: string }[] }>(
    "/chat/conversations",
    undefined,
    DEFAULT_TIMEOUT_MS,
    options,
  );
}

export function conversation(id: number, options?: GetRequestOptions) {
  return request<{
    id: number;
    title: string;
    messages: {
      role: string;
      content: string;
      tools: { name: string }[];
      widgets?: ChatWidget[];
      options?: ChatOption[];
      confirmations?: PersistedConfirmation[];
      created_at: string;
    }[];
  }>(`/chat/conversations/${id}`, undefined, DEFAULT_TIMEOUT_MS, options);
}

export function deleteConversation(id: number) {
  return request<{ status: string }>(`/chat/conversations/${id}`, { method: "DELETE" });
}

export function confirm(token: string, ratingKey?: string) {
  // offer_push: a subtitle request went through and this account has no device
  // set up for notifications yet.
  return request<{
    ok: boolean;
    message: string;
    offer_push?: boolean;
    retryable?: boolean;
    error_code?: string;
    error_params?: Record<string, string | number>;
  }>("/chat/confirm", {
    method: "POST",
    body: JSON.stringify({ token, rating_key: ratingKey ?? null }),
  });
}

export function cancelChatConfirmation(token: string) {
  return request<{ ok: boolean; cancelled?: boolean; message: string }>("/chat/confirm/cancel", {
    method: "POST",
    body: JSON.stringify({ token }),
  });
}

export function prepareEscalation(
  summary?: string,
  conversationId?: number | null,
  signal?: AbortSignal,
) {
  return request<{
    token: string;
    kind: "contact_owner";
    payload: {
      summary?: string;
      severity?: string;
      session_count?: number;
      active_stream?: {
        title?: string;
        player?: string;
        is_transcoding?: boolean;
      };
    };
    conversation_id: number;
  }>("/chat/prepare-escalation", {
    method: "POST",
    body: JSON.stringify({ summary: summary ?? null, conversation_id: conversationId ?? null }),
    signal,
  });
}
