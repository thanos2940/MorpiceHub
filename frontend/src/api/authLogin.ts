import type { User } from "../api";
import {
  API_PREFIX,
  ApiError,
  DEFAULT_TIMEOUT_MS,
  extractErrorCode,
  NetworkError,
  request,
} from "./core";

/**
 * `/auth/claim` answers 202 while the user has not approved the PIN in Plex
 * yet. 202 is a success status, so `request()` would hand that body back as if
 * it were a `User` and the caller would stop polling on the very first tick —
 * which is why signing in only worked if you approved within two seconds.
 * This returns the pending state explicitly instead.
 */
export const PIN_PENDING = "pin_pending" as const;

export function startLogin() {
  return request<{ auth_url: string }>("/auth/pin", { method: "POST" });
}

export async function claimLogin(): Promise<User | typeof PIN_PENDING> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${API_PREFIX}/auth/claim`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
    });
  } catch {
    throw new NetworkError();
  } finally {
    globalThis.clearTimeout(timer);
  }

  if (response.status === 202) return PIN_PENDING;

  if (!response.ok) {
    let detail: unknown = response.statusText;
    let errorCode: string | undefined;
    try {
      const body = await response.json();
      if (response.status === 503 && body?.error === "offline") {
        throw new NetworkError();
      }
      errorCode = extractErrorCode(body);
      detail = body.detail ?? body;
    } catch (error) {
      if (error instanceof NetworkError) throw error;
      /* non-JSON error body */
    }
    throw new ApiError(response.status, detail, errorCode);
  }

  return (await response.json()) as User;
}
