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

/**
 * Collects the latest resolved `admin_reply_escalation` confirmation state per
 * escalation ID in chronological message order.
 */
export function buildResolvedEscalationsMap(
  messages: ReadonlyArray<{ confirmations?: ReadonlyArray<EscalationConfirmationLike> }>,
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
  return map;
}
