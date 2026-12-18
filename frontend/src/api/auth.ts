import type { User } from "../api";
import { request } from "./core";

export function me(signal?: AbortSignal) {
  return request<User>("/auth/me", signal ? { signal } : undefined);
}

export function setLocale(locale: string) {
  return request<User>("/auth/me", { method: "PATCH", body: JSON.stringify({ locale }) });
}

export function logout() {
  return request<{ status: string }>("/auth/logout", { method: "POST" });
}
