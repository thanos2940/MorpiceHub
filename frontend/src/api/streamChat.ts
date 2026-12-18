import type { ChatEvent, StreamChatOptions, StreamChatParams } from "../api";
import { API_PREFIX, clearApiCache, emitApiTransport } from "./core";

export async function streamChat(params: StreamChatParams): Promise<void>;
export async function streamChat(
  message: string,
  conversationId: number | null,
  onEvent: (event: ChatEvent) => void,
  signal?: AbortSignal,
  options?: StreamChatOptions,
): Promise<void>;
export async function streamChat(
  messageOrParams: string | StreamChatParams,
  conversationIdArg: number | null = null,
  onEventArg?: (event: ChatEvent) => void,
  signalArg?: AbortSignal,
  optionsArg?: StreamChatOptions,
): Promise<void> {
  const params: StreamChatParams =
    typeof messageOrParams === "string"
      ? {
          message: messageOrParams,
          conversationId: conversationIdArg,
          onEvent: onEventArg!,
          signal: signalArg,
          ...(optionsArg ?? {}),
        }
      : messageOrParams;

  const {
    message,
    conversationId = null,
    onEvent,
    signal,
    subtitleRequestId,
    context,
    imageBase64,
    imageMimeType,
  } = params;

  const payload: Record<string, unknown> = {
    message,
    conversation_id: conversationId,
  };
  if (subtitleRequestId != null) {
    payload.subtitle_request_id = subtitleRequestId;
  }
  if (context != null) {
    payload.context = context;
  }
  if (imageBase64 && imageMimeType) {
    payload.image_base64 = imageBase64;
    payload.image_mime_type = imageMimeType;
  }
  if (signal?.aborted) return;

  let response: Response;
  try {
    response = await fetch(`${API_PREFIX}/chat/stream`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) return;
    emitApiTransport({ type: "offline" });
    throw error;
  }

  if (signal?.aborted) return;

  if (!response.ok) {
    if (response.status === 401) {
      clearApiCache();
      emitApiTransport({ type: "unauthorized", status: 401, path: "/chat/stream" });
      if (!signal?.aborted) onEvent({ type: "error", code: "unauthorized" });
      return;
    }
    let detail: unknown = null;
    let bodyError: unknown = null;
    try {
      const body = await response.json();
      detail = body?.detail ?? null;
      bodyError = body?.error ?? null;
    } catch {
      /* ignore */
    }
    if (signal?.aborted) return;
    if (response.status === 503 && bodyError === "offline") {
      emitApiTransport({ type: "offline" });
      onEvent({ type: "error", code: "assistant_unreachable" });
      return;
    }
    if (response.status === 429) {
      const retry =
        detail && typeof detail === "object" && "retry_after" in detail
          ? (detail as { retry_after: number }).retry_after
          : 0;
      onEvent({ type: "error", code: `rate_limited:${retry}` });
      return;
    }
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      onEvent({ type: "error", code: "assistant_unreachable" });
      return;
    }
    onEvent({ type: "error", code: "assistant_error" });
    return;
  }

  emitApiTransport({ type: "online" });

  const reader = response.body?.getReader();
  if (!reader) {
    if (!signal?.aborted) onEvent({ type: "error", code: "assistant_unreachable" });
    return;
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let sawTerminalEvent = false;

  const processFrame = (frame: string) => {
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");

    if (data) {
      try {
        const parsed = JSON.parse(data) as ChatEvent;
        if (signal?.aborted) return;
        if (parsed.type === "done" || parsed.type === "error") {
          sawTerminalEvent = true;
        }
        onEvent(parsed);
      } catch {
        /* skip malformed frame rather than killing the stream */
      }
    }
  };

  const cancelReader = () => {
    void reader.cancel().catch(() => undefined);
  };
  const onAbort = () => {
    cancelReader();
  };

  if (signal) {
    if (signal.aborted) {
      cancelReader();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    while (true) {
      if (signal?.aborted) {
        cancelReader();
        return;
      }
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        cancelReader();
        return;
      }
      if (done) {
        buffer += decoder.decode().replace(/\r\n/g, "\n");
        break;
      }

      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

      // SSE frames are separated by a blank line.
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        if (signal?.aborted) {
          cancelReader();
          return;
        }
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        processFrame(frame);
        boundary = buffer.indexOf("\n\n");
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (signal?.aborted) {
      cancelReader();
    }
  }

  if (buffer.trim()) {
    processFrame(buffer);
  }

  if (!sawTerminalEvent && !signal?.aborted) {
    onEvent({ type: "error", code: "assistant_unreachable" });
  }
}
