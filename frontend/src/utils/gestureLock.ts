/**
 * Shared touch-axis lock coordinator for competing mobile touch gestures.
 *
 * Only one axis ("horizontal" for tab swipes, "vertical" for pull-to-refresh)
 * may own a given touch sequence. Consumers claim their axis once movement
 * crosses their lock threshold and always release on touchend, touchcancel,
 * multi-touch start, and unmount so gestures can never become stuck.
 */
export type GestureAxis = "horizontal" | "vertical";
/** Touches starting this close to the left edge belong to swipe-back. */
export const SWIPE_BACK_EDGE_PX = 26;
export const PULL_AXIS_LOCK_PX = 10; // movement before committing to vertical pull vs rejecting
export type PullAxis = "pending" | "vertical" | "rejected";

/**
 * Decides whether a touch starting at the top of a list is a downward pull or
 * should be rejected (horizontal swipe / diagonal tie / upward scroll).
 */
export function resolvePullAxis(axis: PullAxis, dx: number, dy: number): PullAxis {
  if (axis !== "pending") return axis;
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX < PULL_AXIS_LOCK_PX && absY < PULL_AXIS_LOCK_PX) return "pending";
  if (dy <= 0 || absX >= absY) return "rejected";
  return "vertical";
}

let activeAxis: GestureAxis | null = null;

/** Returns the axis currently owning the active touch sequence, or null. */
export function getGestureLock(): GestureAxis | null {
  return activeAxis;
}

/**
 * Attempts to claim ownership for `axis`.
 * Succeeds when no axis holds the lock or `axis` already holds it.
 */
export function claimGestureLock(axis: GestureAxis): boolean {
  if (activeAxis !== null && activeAxis !== axis) {
    return false;
  }
  activeAxis = axis;
  return true;
}

/**
 * Releases the lock if `axis` is omitted or matches the current owner.
 */
export function releaseGestureLock(axis?: GestureAxis): void {
  if (axis === undefined || activeAxis === axis) {
    activeAxis = null;
  }
}

/** Unconditionally clears the active gesture lock. */
export function resetGestureLock(): void {
  activeAxis = null;
}
