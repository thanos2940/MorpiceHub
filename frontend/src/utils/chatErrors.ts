/** Helpers for parsing and formatting live cooldown error codes in Chat. */

export function parseCooldownSeconds(code?: string): number {
  if (!code) return 0;
  const [base, argument] = code.split(":");
  if (base === "rate_limited") {
    const parsed = Number(argument ?? 0);
    return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : 0;
  }
  if (base === "assistant_unavailable") {
    const parsed = argument != null && argument !== "" ? Number(argument) : 60;
    return Number.isFinite(parsed) && parsed > 0 ? Math.ceil(parsed) : 0;
  }
  return 0;
}

export function isCooldownErrorCode(code?: string): boolean {
  if (!code) return false;
  const base = code.split(":")[0];
  return base === "rate_limited" || base === "assistant_unavailable";
}

export function formatCooldownDuration(seconds: number, language: string): string {
  const clamped = Math.max(0, Math.ceil(seconds));
  if (clamped >= 60) {
    const mins = Math.floor(clamped / 60);
    const secs = clamped % 60;
    return `${mins}:${String(secs).padStart(2, "0")}`;
  }
  const unit = language.toLowerCase().startsWith("el") ? "δ" : "s";
  return `${clamped}${unit}`;
}
