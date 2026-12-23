/** Small platform checks shared by the gesture code. */

export function isIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

/** Running from the home screen rather than in a browser tab. */
export function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const mediaMatch =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches;
  const navStandalone =
    (window.navigator as { standalone?: boolean } | undefined)?.standalone === true;
  return mediaMatch || navStandalone;
}

export function isTouchDevice(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches
  );
}

const MODAL_SELECTOR = '[role="dialog"], [role="alertdialog"], [aria-modal="true"]';

/** True while a modal sheet, alert dialog, or lightbox owns the screen. */
export function isModalOpen(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector(MODAL_SELECTOR));
}
