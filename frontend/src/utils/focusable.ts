/**
 * Elements that can take keyboard focus. Lives outside `useModalDialog` so
 * hooks that only need the selector (e.g. `useTransitionFocus`) do not pull
 * the lazily loaded `ui-shared` chunk into a route's static imports.
 */
export const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
