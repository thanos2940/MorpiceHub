import {
  NetworkError,
  RequestTimeoutError,
  type PersistedConfirmation,
} from "../api";
import type { Confirmation } from "../components/ChatConfirmationCards";

/**
 * True when a confirmation call failed in a way where the server may have
 * already claimed and executed (or still be executing) the token.
 *
 * Real HTTP 4xx/5xx `ApiError` responses and intentional `RequestAbortedError`
 * cancellations are explicitly NOT uncertain.
 */
export function isUncertainConfirmationError(error: unknown): boolean {
  return error instanceof RequestTimeoutError || error instanceof NetworkError;
}

export function findPersistedConfirmation(
  conversationMessages: ReadonlyArray<{ confirmations?: PersistedConfirmation[] }>,
  token: string,
): PersistedConfirmation | null {
  for (let i = conversationMessages.length - 1; i >= 0; i -= 1) {
    const confirmations = conversationMessages[i]?.confirmations;
    if (!confirmations?.length) continue;
    const match = confirmations.find((c) => c.token === token);
    if (match) return match;
  }
  return null;
}

export interface ReconcileConfirmationResult<
  TMessage extends { confirmations?: Confirmation[]; error?: string; errorText?: string },
> {
  reconciled: boolean;
  persistedState: PersistedConfirmation["state"] | null;
  messages: TMessage[];
}

/**
 * Reconcile a local confirmation card against the persisted conversation from
 * `GET /api/chat/conversations/{id}`.
 *
 * Only terminal persisted states (`resolved` or `cancelled`) overwrite the
 * local `reconciling` card; a persisted `pending` state means the backend has
 * not committed a final outcome yet, so the card stays in `reconciling`.
 */
export function reconcileConfirmationMessages<
  TMessage extends { confirmations?: Confirmation[]; error?: string; errorText?: string },
>(
  messages: TMessage[],
  token: string,
  conversationMessages: ReadonlyArray<{ confirmations?: PersistedConfirmation[] }>,
): ReconcileConfirmationResult<TMessage> {
  const persisted = findPersistedConfirmation(conversationMessages, token);
  if (!persisted) {
    return { reconciled: false, persistedState: null, messages };
  }
  if (persisted.state !== "resolved" && persisted.state !== "cancelled") {
    return { reconciled: false, persistedState: persisted.state, messages };
  }

  let updated = false;
  const nextMessages = messages.map((m) => {
    if (!m.confirmations?.some((c) => c.token === token)) {
      return m;
    }
    updated = true;
    return {
      ...m,
      error: undefined,
      errorText: undefined,
      confirmations: m.confirmations.map((c) =>
        c.token === token
          ? {
              ...c,
              state: persisted.state,
              outcome: persisted.outcome ?? c.outcome,
            }
          : c,
      ),
    };
  });

  return {
    reconciled: updated,
    persistedState: persisted.state,
    messages: updated ? nextMessages : messages,
  };
}
