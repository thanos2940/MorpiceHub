import type { AppConfig } from "../api";
import { DEFAULT_TIMEOUT_MS, request, type GetRequestOptions } from "./core";

export function config(options?: GetRequestOptions) {
  return request<AppConfig>("/config", undefined, DEFAULT_TIMEOUT_MS, options);
}
