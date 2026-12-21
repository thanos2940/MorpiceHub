export function formatShortDate(
  raw: string | null | undefined,
  language: string,
): string | null {
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return parsed.toLocaleDateString(language.startsWith("el") ? "el-GR" : "en-US", {
    month: "short",
    day: "numeric",
  });
}
