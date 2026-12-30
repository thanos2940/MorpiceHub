import type { ChatWidget } from "../api";

function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const propVal = record[key];
    if (propVal === undefined) continue;
    sorted[key] = canonicalizeJsonValue(propVal);
  }
  return sorted;
}

/**
 * Serializes a ChatWidget payload with recursively sorted object keys and
 * preserved array order, matching backend `json.dumps(widget, sort_keys=True)`.
 */
export function serializeWidgetCanonical(widget: ChatWidget): string {
  return JSON.stringify(canonicalizeJsonValue(widget));
}

/**
 * Appends `incoming` to `existing` unless an identical canonical payload is
 * already present. Returns the original `existing` reference for duplicates.
 */
export function appendUniqueWidget<T extends ChatWidget>(
  existing: T[],
  incoming: T,
): T[] {
  const incomingKey = serializeWidgetCanonical(incoming);
  if (existing.some((w) => serializeWidgetCanonical(w) === incomingKey)) {
    return existing;
  }
  return [...existing, incoming];
}

export interface ApprovalConfirmationLike {
  kind: string;
  state: string;
  approval?: {
    request_id?: string | number | null;
  } | null;
}

function stringSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

/**
 * Collects resolved `admin_review_pulsarr_approval` request IDs across messages.
 * Returns `previous` when the set of resolved IDs is unchanged so downstream
 * `React.memo` consumers keep a stable prop reference during streaming flushes.
 */
export function buildResolvedApprovalIdsSet(
  messages: ReadonlyArray<{ confirmations?: ReadonlyArray<ApprovalConfirmationLike> }>,
  previous?: Set<string>,
): Set<string> {
  const ids = new Set<string>();
  for (const msg of messages) {
    for (const conf of msg.confirmations ?? []) {
      if (
        conf.kind === "admin_review_pulsarr_approval" &&
        conf.state === "resolved" &&
        conf.approval?.request_id
      ) {
        ids.add(String(conf.approval.request_id));
      }
    }
  }
  if (previous && stringSetsEqual(previous, ids)) {
    return previous;
  }
  return ids;
}

export interface ResolvedEscalationState {
  status: string;
  reply?: string | null;
}

export interface EscalationConfirmationLike {
  kind: string;
  state: string;
  escalation?: {
    escalation_id: number;
    status: string;
    reply?: string | null;
  } | null;
}

function resolvedEscalationsMapsEqual(
  a: ReadonlyMap<string, ResolvedEscalationState>,
  b: ReadonlyMap<string, ResolvedEscalationState>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [id, entry] of a) {
    const other = b.get(id);
    if (!other) return false;
    if (entry.status !== other.status || (entry.reply ?? null) !== (other.reply ?? null)) {
      return false;
    }
  }
  return true;
}

/**
 * Collects the latest resolved `admin_reply_escalation` confirmation state per
 * escalation ID in chronological message order. Returns `previous` when the
 * resolved entries are unchanged so downstream `React.memo` consumers keep a
 * stable prop reference during streaming flushes.
 */
export function buildResolvedEscalationsMap(
  messages: ReadonlyArray<{ confirmations?: ReadonlyArray<EscalationConfirmationLike> }>,
  previous?: Map<string, ResolvedEscalationState>,
): Map<string, ResolvedEscalationState> {
  const map = new Map<string, ResolvedEscalationState>();
  for (const msg of messages) {
    for (const conf of msg.confirmations ?? []) {
      if (
        conf.kind === "admin_reply_escalation" &&
        conf.state === "resolved" &&
        conf.escalation?.escalation_id != null
      ) {
        const id = String(conf.escalation.escalation_id);
        const prev = map.get(id);
        const nextReply = conf.escalation.reply?.trim() ? conf.escalation.reply : null;
        map.set(id, {
          status: conf.escalation.status || prev?.status || "open",
          reply: nextReply ?? prev?.reply ?? null,
        });
      }
    }
  }
  if (previous && resolvedEscalationsMapsEqual(previous, map)) {
    return previous;
  }
  return map;
}
