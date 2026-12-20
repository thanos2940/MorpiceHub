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
