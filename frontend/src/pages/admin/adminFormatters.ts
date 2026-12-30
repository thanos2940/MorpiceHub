import type { OfflineActionGuard, OfflineActionProps } from "../../hooks/useOfflineActionGuard";
import { usePerKeyBusy as usePerKeyBusyImpl } from "../../hooks/usePerKeyBusy";

export function usePerKeyBusy() {
  return usePerKeyBusyImpl();
}

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
const dateOnlyFormatters = new Map<string, Intl.DateTimeFormat>();

/**
 * Disabled/ARIA props for an admin mutation button. Admin.tsx owns the one
 * offline guard (and renders the hint it points at); a tab rendered without
 * a guard only honours its own `disabled` state.
 */
export function guardedActionProps(
  guard: OfflineActionGuard | undefined,
  disabled = false,
): Partial<OfflineActionProps> & { disabled: boolean } {
  return guard ? guard.getActionProps(disabled) : { disabled };
}

export function formatDateTime(iso: string | null | undefined, lang: "el" | "en"): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const locale = lang === "el" ? "el-GR" : "en-US";
  let fmt = dateTimeFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    dateTimeFormatters.set(locale, fmt);
  }
  return fmt.format(d);
}

export function formatDateOnly(iso: string | null | undefined, lang: "el" | "en"): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const locale = lang === "el" ? "el-GR" : "en-US";
  let fmt = dateOnlyFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
    });
    dateOnlyFormatters.set(locale, fmt);
  }
  return fmt.format(d);
}
