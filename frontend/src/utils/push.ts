/**
 * Push notifications, from the browser's side.
 *
 * Where each device stands:
 * - "unsupported": no Push API at all.
 * - "needs-install": iPhone/iPad in a Safari tab. iOS only offers push to a
 *   web app opened from the Home Screen (iOS 16.4+), so the answer there is
 *   "install it", not "no".
 * - "denied": the user said no, and only the OS settings can undo that.
 * - "off" / "on": whether this device is subscribed.
 */
import { api } from "../api";
import { isIOS, isStandalone } from "./platform";

export type PushState = "unsupported" | "needs-install" | "denied" | "off" | "on";

function supported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

export async function getPushState(): Promise<PushState> {
  if (!supported()) return isIOS() && !isStandalone() ? "needs-install" : "unsupported";
  if (Notification.permission === "denied") return "denied";
  try {
    const subscription = await currentSubscription();
    return subscription && Notification.permission === "granted" ? "on" : "off";
  } catch {
    return "off";
  }
}

/** Base64url → bytes, on a plain ArrayBuffer as PushManager requires. */
function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const padded =
    base64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function register(subscription: PushSubscription): Promise<void> {
  const json = subscription.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) throw new Error("incomplete subscription");
  await api.pushSubscribe({
    endpoint: json.endpoint,
    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
  });
}

/**
 * Ask for permission and subscribe this device. Must run straight from a tap:
 * iOS only shows the permission prompt inside a user gesture, so the prompt
 * is the very first thing awaited.
 */
export async function enablePush(): Promise<PushState> {
  if (!supported()) return getPushState();
  const permission = await Notification.requestPermission();
  if (permission === "denied") return "denied";
  if (permission !== "granted") return "off";

  const registration = await navigator.serviceWorker.ready;
  const { public_key } = await api.pushKey();
  let subscription = await registration.pushManager.getSubscription();
  // A subscription made against an older server key can no longer be
  // reached; replace it rather than registering a dead one.
  const existingKey = subscription?.options.applicationServerKey;
  if (subscription && existingKey) {
    const current = keyBytes(public_key);
    const previous = new Uint8Array(existingKey);
    if (previous.length !== current.length || previous.some((b, i) => b !== current[i])) {
      await subscription.unsubscribe();
      subscription = null;
    }
  }
  subscription ??= await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: keyBytes(public_key),
  });
  await register(subscription);
  return "on";
}

export async function disablePush(): Promise<PushState> {
  const subscription = await currentSubscription().catch(() => null);
  if (subscription) {
    await api.pushUnsubscribe(subscription.endpoint).catch(() => undefined);
    await subscription.unsubscribe().catch(() => undefined);
  }
  return getPushState();
}

/**
 * Re-send this device's subscription after sign-in. Cheap, and it keeps the
 * server's copy right when someone else signs in on the same phone or the
 * browser has quietly rotated the subscription.
 */
export async function syncPush(): Promise<void> {
  if (!supported() || Notification.permission !== "granted") return;
  try {
    const subscription = await currentSubscription();
    if (subscription) await register(subscription);
  } catch {
    /* next launch tries again */
  }
}
