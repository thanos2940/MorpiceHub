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

export interface ReconcileConfirmationNotices {
  idleNotice?: string;
  expiredNotice?: string;
}

export interface ReconcileConfirmationResult<
  TMessage extends { confirmations?: Confirmation[]; error?: string; errorText?: string },
> {
  reconciled: boolean;
  persistedState: PersistedConfirmation["state"] | null;
  liveStatus?: PersistedConfirmation["live_status"] | null;
  messages: TMessage[];
}

/**
 * True when any confirmation on a message still requires user attention or
 * status resolution, so quick-reply chips should remain hidden.
 */
export function hasActiveConfirmation(
  confirmations?: ReadonlyArray<{ state: Confirmation["state"] }>,
): boolean {
  return Boolean(
    confirmations?.some(
      (c) => c.state === "pending" || c.state === "sending" || c.state === "reconciling",
    ),
  );
}

/**
 * Reconcile a local confirmation card against the persisted conversation from
 * `GET /api/chat/conversations/{id}`.
 *
 * - Terminal persisted states (`resolved` or `cancelled`) overwrite the local
 *   `reconciling` card directly.
 * - A persisted `pending` state with `live_status === "idle"` restores the card
 *   to `pending` with an optional retryable notice so the user can retry or cancel.
 * - A persisted `pending` state with `live_status === "expired"` closes the card
 *   as `cancelled` with an optional expiry notice.
 * - A persisted `pending` state with `live_status === "running"` (or absent for
 *   older backends) keeps the card in `reconciling`.
 */
export function reconcileConfirmationMessages<
  TMessage extends { confirmations?: Confirmation[]; error?: string; errorText?: string },
>(
  messages: TMessage[],
  token: string,
  conversationMessages: ReadonlyArray<{ confirmations?: PersistedConfirmation[] }>,
  notices?: ReconcileConfirmationNotices,
): ReconcileConfirmationResult<TMessage> {
  const persisted = findPersistedConfirmation(conversationMessages, token);
  if (!persisted) {
    return { reconciled: false, persistedState: null, liveStatus: null, messages };
  }

  const liveStatus = persisted.live_status ?? null;

  if (persisted.state === "pending") {
    if (liveStatus !== "idle" && liveStatus !== "expired") {
      return { reconciled: false, persistedState: persisted.state, liveStatus, messages };
    }

    let updated = false;
    const nextMessages = messages.map((m) => {
      if (!m.confirmations?.some((c) => c.token === token)) {
        return m;
      }
      updated = true;
      if (liveStatus === "idle") {
        return {
          ...m,
          error: undefined,
          errorText: notices?.idleNotice ?? m.errorText,
          confirmations: m.confirmations.map((c) =>
            c.token === token
              ? {
                  ...c,
                  state: "pending" as const,
                  outcome: undefined,
                  reconcileExhausted: false,
                  errorCode: undefined,
                  errorText: undefined,
                }
              : c,
          ),
        };
      }
      return {
        ...m,
        error: undefined,
        errorText: undefined,
        confirmations: m.confirmations.map((c) =>
          c.token === token
            ? {
                ...c,
                state: "cancelled" as const,
                outcome: notices?.expiredNotice ?? persisted.outcome ?? c.outcome,
                reconcileExhausted: false,
                errorCode: undefined,
                errorText: undefined,
              }
            : c,
        ),
      };
    });

    return {
      reconciled: updated,
      persistedState: persisted.state,
      liveStatus,
      messages: updated ? nextMessages : messages,
    };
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
              reconcileExhausted: false,
              errorCode: undefined,
              errorText: undefined,
            }
          : c,
      ),
    };
  });

  return {
    reconciled: updated,
    persistedState: persisted.state,
    liveStatus,
    messages: updated ? nextMessages : messages,
  };
}
