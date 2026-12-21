const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
const dateOnlyFormatters = new Map<string, Intl.DateTimeFormat>();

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
