/**
 * A light tap of haptic feedback, where the platform allows a web app one.
 *
 * - Android: the Vibration API, with a pulse short enough to feel like a
 *   click rather than a buzz.
 * - iPhone: Safari has no vibration API, but from iOS 18 toggling a native
 *   `<input type="checkbox" switch>` plays the system's selection haptic.
 *   Clicking a hidden one is the only haptic a web app can trigger there. It
 *   must happen inside a user gesture (a tap or the end of a drag), which is
 *   where this is called from.
 * - Everywhere else it silently does nothing, which is the right fallback for
 *   something purely decorative.
 *
 * Use sparingly: to confirm a gesture crossed its threshold (pull to refresh,
 * swipe back, swipe to delete), not on every tap.
 */
let switchLabel: HTMLLabelElement | null = null;

function iosSwitch(): HTMLLabelElement | null {
  if (switchLabel) return switchLabel;
  if (typeof document === "undefined") return null;
  const label = document.createElement("label");
  label.setAttribute("aria-hidden", "true");
  label.style.cssText =
    "position:fixed;left:-9999px;top:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.setAttribute("switch", "");
  input.tabIndex = -1;
  label.appendChild(input);
  document.body.appendChild(label);
  switchLabel = label;
  return label;
}

export function haptic(): void {
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate(8);
      return;
    }
    iosSwitch()?.click();
  } catch {
    /* decorative only */
  }
}
