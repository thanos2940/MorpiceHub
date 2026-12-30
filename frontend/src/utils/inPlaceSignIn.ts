export type InPlaceSignInListener = () => void;

const inPlaceSignInListeners = new Set<InPlaceSignInListener>();
let pendingInPlaceSignIn = false;

/**
 * Register a SessionExpiredBanner listener for in-place Plex PIN sign-in.
 * If `triggerInPlaceSignIn()` was called while the lazy banner chunk was still
 * loading, the queued one-shot trigger fires immediately after mount.
 */
export function registerInPlaceSignInListener(
  listener: InPlaceSignInListener,
): () => void {
  inPlaceSignInListeners.add(listener);
  if (pendingInPlaceSignIn) {
    pendingInPlaceSignIn = false;
    listener();
  }
  return () => {
    inPlaceSignInListeners.delete(listener);
  };
}

/**
 * Trigger the mounted SessionExpiredBanner's in-place Plex PIN sign-in flow
 * without unmounting the active page. Queues a one-shot trigger if the lazy
 * banner chunk has not mounted yet.
 */
export function triggerInPlaceSignIn(): boolean {
  if (inPlaceSignInListeners.size === 0) {
    pendingInPlaceSignIn = true;
    return false;
  }
  pendingInPlaceSignIn = false;
  for (const listener of inPlaceSignInListeners) {
    listener();
  }
  return true;
}

/**
 * Clear any queued one-shot trigger (primarily for test isolation).
 */
export function clearPendingInPlaceSignIn(): void {
  pendingInPlaceSignIn = false;
}
