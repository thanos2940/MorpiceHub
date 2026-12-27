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

export interface HydrateConfirmationNotices {
  inProgressNotice?: string;
  expiredNotice?: string;
}

export interface HydratedConfirmationState {
  state: Confirmation["state"];
  outcome?: string;
  reconcileExhausted?: boolean;
  shouldReconcile: boolean;
}

/**
 * Hydrate a persisted confirmation from `GET /api/chat/conversations/{id}`
 * using backend `live_status` when the persisted state is still `pending`.
 *
 * - `running` -> render as `reconciling` and resume status polling.
 * - `expired` -> render as closed `cancelled` with localized expiry notice.
 * - `idle` or absent -> keep actionable `pending` state.
 * - Terminal states (`resolved`, `cancelled`) pass through unchanged.
 */
export function hydratePersistedConfirmationState(
  persisted: Pick<PersistedConfirmation, "state" | "outcome" | "live_status">,
  notices?: HydrateConfirmationNotices,
): HydratedConfirmationState {
  if (persisted.state !== "pending") {
    return {
      state: persisted.state,
      outcome: persisted.outcome ?? undefined,
      shouldReconcile: false,
    };
  }

  if (persisted.live_status === "running") {
    return {
      state: "reconciling",
      outcome: persisted.outcome ?? notices?.inProgressNotice,
      reconcileExhausted: false,
      shouldReconcile: true,
    };
  }

  if (persisted.live_status === "expired") {
    return {
      state: "cancelled",
      outcome: persisted.outcome ?? notices?.expiredNotice,
      reconcileExhausted: false,
      shouldReconcile: false,
    };
  }

  return {
    state: "pending",
    outcome: persisted.outcome ?? undefined,
    shouldReconcile: false,
  };
}

/**
 * Collect `(messageId, token)` pairs for confirmations currently in the
 * `reconciling` state so callers can resume status polling after loading
 * initial or paginated history.
 */
export function collectReconcilingConfirmations(
  messages: ReadonlyArray<{
    id: string;
    confirmations?: ReadonlyArray<Pick<Confirmation, "token" | "state">>;
  }>,
): Array<{ messageId: string; token: string }> {
  const targets: Array<{ messageId: string; token: string }> = [];
  for (const message of messages) {
    for (const confirmation of message.confirmations ?? []) {
      if (confirmation.state === "reconciling") {
        targets.push({ messageId: message.id, token: confirmation.token });
      }
    }
  }
  return targets;
}

/**
 * True when an in-flight confirmation resolution no longer belongs to the
 * active mounted thread (e.g. user switched conversations, started a new chat,
 * or navigated away before `api.confirm` settled).
 *
 * Uses the monotonic thread epoch (which advances only on thread switches or
 * resets) rather than the chat stream request epoch, so sending a follow-up
 * message in the same thread does not invalidate an in-flight confirmation.
 */
export function isConfirmationContextStale(params: {
  mounted: boolean;
  snapshotConversationId: number | null;
  currentConversationId: number | null;
  snapshotThreadEpoch: number;
  currentThreadEpoch: number;
}): boolean {
  return (
    !params.mounted ||
    params.currentThreadEpoch !== params.snapshotThreadEpoch ||
    params.currentConversationId !== params.snapshotConversationId
  );
}

/**
 * Compute the local `reconciling` card state when a confirmation is still
 * running or ended with an uncertain transport error. When no conversation ID
 * is available yet, immediately enter the exhausted recovery state so the user
 * gets a working Cancel action instead of an infinite spinner.
 */
export function getReconcilingConfirmationUpdate(params: {
  conversationId: number | null;
  pollingOutcome: string;
  unavailableOutcome: string;
}): {
  state: "reconciling";
  outcome: string;
  reconcileExhausted: boolean;
  shouldPoll: boolean;
} {
  if (params.conversationId == null) {
    return {
      state: "reconciling",
      outcome: params.unavailableOutcome,
      reconcileExhausted: true,
      shouldPoll: false,
    };
  }
  return {
    state: "reconciling",
    outcome: params.pollingOutcome,
    reconcileExhausted: false,
    shouldPoll: true,
  };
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
