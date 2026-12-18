import { DEFAULT_TIMEOUT_MS, request, type GetRequestOptions } from "./core";

export function pushKey(options?: GetRequestOptions) {
  return request<{ public_key: string }>("/push/key", undefined, DEFAULT_TIMEOUT_MS, options);
}

export function pushSubscribe(subscription: {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}) {
  return request<{ status: string }>("/push/subscribe", {
    method: "POST",
    body: JSON.stringify(subscription),
  });
}

export function pushUnsubscribe(endpoint: string) {
  return request<{ status: string }>("/push/unsubscribe", {
    method: "POST",
    body: JSON.stringify({ endpoint }),
  });
}

export function pushTest() {
  return request<{ delivered: number }>("/push/test", { method: "POST" });
}
