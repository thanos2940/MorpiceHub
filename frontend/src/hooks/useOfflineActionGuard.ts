import { useCallback, useId, useMemo } from "react";
import { useTranslation } from "react-i18next";

import { useOptionalAuth } from "../auth";

export type OfflineHintKey = "requests.offlineAction" | "subtitles.recentOfflineHint";

export type OfflineActionProps = {
  disabled: boolean;
  "aria-disabled": true | undefined;
  title: string | undefined;
  "aria-describedby": string | undefined;
};

export type UseOfflineActionGuardOptions = {
  /** Optional explicit offline override (defaults to `useAuth().offline`). */
  offline?: boolean;
  /** Localized hint key to display and attach via `title` / `aria-describedby`. */
  hintKey?: OfflineHintKey;
};

export type OfflineActionGuard = {
  /** Whether offline gating is currently active. */
  offline: boolean;
  /** Localized hint string when offline, or `undefined` when online (ideal for `title`). */
  hint: string | undefined;
  /** Always-resolved localized hint string for visible or `sr-only` helper text. */
  hintText: string;
  /** Stable DOM `id` to attach to the helper element referenced by `aria-describedby`. */
  hintId: string;
  /** Returns consistent disabled, `aria-disabled`, `title`, and `aria-describedby` props. */
  getActionProps: (extraDisabled?: boolean) => OfflineActionProps;
};

/**
 * Shared offline gating helper for network-dependent buttons, interactive rows,
 * and card overflow sheets. Reads `offline` from `useAuth()` by default and
 * returns consistent disabled / ARIA attributes plus localized hint metadata.
 */
export function useOfflineActionGuard(
  options: UseOfflineActionGuardOptions = {},
): OfflineActionGuard {
  const auth = useOptionalAuth();
  const { t } = useTranslation();
  const hintId = useId();

  const offline = options.offline ?? auth?.offline ?? false;
  const hintKey: OfflineHintKey = options.hintKey ?? "requests.offlineAction";
  const hintText = t(hintKey);
  const hint = offline ? hintText : undefined;

  const getActionProps = useCallback(
    (extraDisabled = false): OfflineActionProps => ({
      disabled: Boolean(extraDisabled || offline),
      "aria-disabled": offline ? true : undefined,
      title: offline ? hintText : undefined,
      "aria-describedby": offline ? hintId : undefined,
    }),
    [offline, hintText, hintId],
  );

  return useMemo(
    () => ({
      offline,
      hint,
      hintText,
      hintId,
      getActionProps,
    }),
    [offline, hint, hintText, hintId, getActionProps],
  );
}
