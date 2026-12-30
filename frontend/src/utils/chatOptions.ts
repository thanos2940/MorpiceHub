import type { ChatOption } from "../api";

/**
 * Strip combining diacritical marks (e.g. Greek tonos) via Unicode NFD
 * decomposition. Kept local so Chat.tsx does not statically pull in utils/media.ts.
 */
function stripDiacritics(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export type ResolvedChipIntent = "escalate" | "other" | "solved" | "failed" | "prompt";

// Normalized (diacritic-stripped) option-chip patterns.
// Deliberately avoid `\b` because JavaScript's word boundary is ASCII-only and
// fails on Greek characters.
export const SOLVED_OPTION_RE = /(?:λυθηκε|ευχαριστω|fixed|thanks|solved)/i;
export const FAILED_OPTION_RE = /(?:δεν δουλεψε|didn['’]t work|did not work|failed)/i;

const OTHER_OPTION_WORDS = new Set(["other", "type", "αλλο"]);

/** Unicode-aware word split with diacritic normalization. */
export function isOtherOption(option: string): boolean {
  if (option.includes("...") || option.includes("…")) return true;
  return stripDiacritics(option)
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .some((word) => OTHER_OPTION_WORDS.has(word));
}

export function matchesOwnerOption(label: string, ownerName: string): boolean {
  const normLabel = stripDiacritics(label).toLocaleLowerCase();
  if (/(?:discord|ιδιοκτητ|owner)/i.test(normLabel)) return true;
  const cleanOwner = stripDiacritics(ownerName.trim()).toLocaleLowerCase();
  if (!cleanOwner) return false;
  if (normLabel.includes(cleanOwner)) return true;
  if (cleanOwner.length >= 4 && normLabel.includes(cleanOwner.slice(0, -1))) return true;
  return false;
}

/**
 * Single mutually exclusive classifier for quick-reply chips, shared across
 * chip styling, icon rendering, and tap dispatch.
 */
export function classifyOptionIntent(
  option: ChatOption,
  ownerName: string,
): ResolvedChipIntent {
  if (typeof option !== "string" && option.intent) {
    return option.intent;
  }
  const label = typeof option === "string" ? option : option.label;
  if (matchesOwnerOption(label, ownerName)) return "escalate";
  if (isOtherOption(label)) return "other";
  const normLabel = stripDiacritics(label);
  if (SOLVED_OPTION_RE.test(normLabel)) return "solved";
  if (FAILED_OPTION_RE.test(normLabel)) return "failed";
  return "prompt";
}

/**
 * Resolves the escalation summary for an escalate quick-reply chip, preferring
 * the backend-supplied structured prompt when present.
 */
export function resolveEscalationPrompt(
  option: ChatOption,
  lastUserContent?: string | null,
): string {
  const label = typeof option === "string" ? option : option.label;
  const explicitPrompt = typeof option === "string" ? "" : (option.prompt ?? "").trim();
  if (explicitPrompt) return explicitPrompt;
  return lastUserContent || label;
}

const COMPLETE_OPTION_BLOCK_RE = /\s*\[Options:[^\]]*\]\s*$/i;
const PARTIAL_OPTION_OPEN_RE = /\s*\[Options:[^\]]*$/i;
const PARTIAL_OPTION_PREFIX = "[options:";

/**
 * Hide complete or partially streamed trailing `[Options: ...]` blocks while
 * assistant text is still arriving so raw option syntax never flashes on screen.
 */
export function stripStreamingOptionSuffix(text: string): string {
  if (!text) return text;
  let out = text.replace(COMPLETE_OPTION_BLOCK_RE, "");
  out = out.replace(PARTIAL_OPTION_OPEN_RE, "");

  // Also hold back an incomplete leading prefix of "[Options:" at the very end
  // (e.g. "[", "[O", "[Opt", "[Options") right after whitespace or start of text.
  const lastBracket = out.lastIndexOf("[");
  if (lastBracket !== -1) {
    const tail = out.slice(lastBracket);
    if (
      tail.length < PARTIAL_OPTION_PREFIX.length &&
      PARTIAL_OPTION_PREFIX.startsWith(tail.toLowerCase()) &&
      (lastBracket === 0 || /\s/.test(out[lastBracket - 1]))
    ) {
      out = out.slice(0, lastBracket).trimEnd();
    }
  }
  return out;
}
