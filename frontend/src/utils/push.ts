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

const OPT_OUT_KEY = "morpice_push_opted_out";
export const PUSH_SYNC_FINGERPRINT_KEY = "morpice_push_sync_fp";
export const PUSH_SYNC_REFRESH_MS = 24 * 60 * 60 * 1000;
const READY_TIMEOUT_MS = 8000;

interface PushSyncFingerprint {
  userId: number;
  endpoint: string;
  publicKey: string;
  syncedAt: number;
}

export interface SyncPushOptions {
  userId?: number | null;
  force?: boolean;
}

let inflightSync: Promise<boolean> | null = null;

function readSyncFingerprint(): PushSyncFingerprint | null {
  try {
    const raw = localStorage.getItem(PUSH_SYNC_FINGERPRINT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PushSyncFingerprint> | null;
    if (
      !parsed ||
      typeof parsed.userId !== "number" ||
      typeof parsed.endpoint !== "string" ||
      typeof parsed.publicKey !== "string" ||
      typeof parsed.syncedAt !== "number"
    ) {
      return null;
    }
    return parsed as PushSyncFingerprint;
  } catch {
    return null;
  }
}

function writeSyncFingerprint(fp: PushSyncFingerprint): void {
  try {
    localStorage.setItem(PUSH_SYNC_FINGERPRINT_KEY, JSON.stringify(fp));
  } catch {
    /* per-device optimization only */
  }
}

export function clearPushSyncFingerprint(): void {
  try {
    localStorage.removeItem(PUSH_SYNC_FINGERPRINT_KEY);
  } catch {
    /* per-device optimization only */
  }
}

function fingerprintMatches(
  fp: PushSyncFingerprint | null,
  userId: number,
  endpoint: string,
  publicKey: string,
): boolean {
  if (!fp) return false;
  if (fp.userId !== userId || fp.endpoint !== endpoint || fp.publicKey !== publicKey) {
    return false;
  }
  const age = Date.now() - fp.syncedAt;
  return age >= 0 && age < PUSH_SYNC_REFRESH_MS;
}

function isOptedOut(): boolean {
  try {
    return localStorage.getItem(OPT_OUT_KEY) === "1";
  } catch {
    return false;
  }
}

function setOptedOut(value: boolean): void {
  try {
    if (value) localStorage.setItem(OPT_OUT_KEY, "1");
    else localStorage.removeItem(OPT_OUT_KEY);
  } catch {
    /* per-device preference only */
  }
}

function supported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/**
 * Wait for an active ServiceWorkerRegistration without hanging forever if the
 * SW cannot register (e.g. dev mode or private browsing). Using `.ready` avoids
 * the cold-start / SW-update race where `getRegistration()` returns undefined
 * and falsely flips the notification toggle to OFF on Android/iOS.
 */
async function readyRegistration(
  timeoutMs = READY_TIMEOUT_MS,
): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator)) return null;
  const base = import.meta.env.BASE_URL || "/";
  const swScope = base.endsWith("/") ? base : `${base}/`;
  const existing =
    (await navigator.serviceWorker.getRegistration(swScope)) ??
    (await navigator.serviceWorker.getRegistration());
  if (existing?.active) return existing;

  return new Promise<ServiceWorkerRegistration | null>((resolve) => {
    const timer = window.setTimeout(() => resolve(existing ?? null), timeoutMs);
    navigator.serviceWorker.ready
      .then((reg) => {
        window.clearTimeout(timer);
        resolve(reg);
      })
      .catch(() => {
        window.clearTimeout(timer);
        resolve(existing ?? null);
      });
  });
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await readyRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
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

function keysMatch(existingKey: ArrayBuffer | null | undefined, serverKeyB64: string): boolean {
  if (!existingKey) return true;
  const current = keyBytes(serverKeyB64);
  const previous = new Uint8Array(existingKey);
  return previous.length === current.length && previous.every((b, i) => b === current[i]);
}

async function register(subscription: PushSubscription): Promise<void> {
  const json = subscription.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) {
    throw new Error("incomplete subscription");
  }
  await api.pushSubscribe({
    endpoint: json.endpoint,
    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
  });
}

/**
 * Ensure this device has a valid subscription matching the server's VAPID key
 * and registered in the backend DB. Only runs when Notification permission is
 * already granted and the user has not explicitly opted out.
 */
async function ensureSubscribed(
  registration: ServiceWorkerRegistration,
  options?: SyncPushOptions,
): Promise<PushSubscription> {
  const { public_key } = await api.pushKey();
  let subscription = await registration.pushManager.getSubscription();
  const hasMatchingKey =
    subscription != null && keysMatch(subscription.options.applicationServerKey, public_key);

  if (
    !options?.force &&
    subscription &&
    hasMatchingKey &&
    typeof options?.userId === "number" &&
    fingerprintMatches(readSyncFingerprint(), options.userId, subscription.endpoint, public_key)
  ) {
    return subscription;
  }

  if (subscription && !hasMatchingKey) {
    await subscription.unsubscribe().catch(() => undefined);
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: keyBytes(public_key),
  });
  await register(subscription);
  if (typeof options?.userId === "number") {
    writeSyncFingerprint({
      userId: options.userId,
      endpoint: subscription.endpoint,
      publicKey: public_key,
      syncedAt: Date.now(),
    });
  } else {
    clearPushSyncFingerprint();
  }
  return subscription;
}

export async function getPushState(options?: { heal?: boolean }): Promise<PushState> {
  if (isIOS() && !isStandalone()) return "needs-install";
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  try {
    const subscription = await currentSubscription();
    if (subscription && Notification.permission === "granted") {
      return "on";
    }
    // Self-heal: if permission is already granted and the user never turned
    // notifications off, Android Chrome / FCM or iOS Safari may have rotated or
    // dropped the PushSubscription in the background. Re-subscribe silently
    // instead of resetting the toggle to OFF.
    if (options?.heal && Notification.permission === "granted" && !isOptedOut()) {
      const recovered = await syncPush();
      if (recovered) return "on";
    }
    return "off";
  } catch {
    return "off";
  }
}

/**
 * Ask for permission and subscribe this device. Must run straight from a tap:
 * iOS only shows the permission prompt inside a user gesture, so the prompt
 * is the very first thing awaited.
 */
export async function enablePush(userId?: number | null): Promise<PushState> {
  if (isIOS() && !isStandalone()) return "needs-install";
  if (!supported()) return "unsupported";
  const permission = await Notification.requestPermission();
  if (permission === "denied") return "denied";
  if (permission !== "granted") return "off";

  setOptedOut(false);
  clearPushSyncFingerprint();
  const registration = await readyRegistration();
  if (!registration) throw new Error("service worker not ready");
  await ensureSubscribed(registration, { userId, force: true });
  return "on";
}

export async function disablePush(): Promise<PushState> {
  setOptedOut(true);
  clearPushSyncFingerprint();
  const subscription = await currentSubscription().catch(() => null);
  if (subscription) {
    await api.pushUnsubscribe(subscription.endpoint).catch(() => undefined);
    await subscription.unsubscribe().catch(() => undefined);
  }
  return getPushState();
}

/**
 * Re-send (and self-heal if dropped/rotated) this device's subscription after
 * sign-in, SW updates, or returning to the app. Cheap, deduplicated, and keeps
 * both Android and iOS devices subscribed without resetting the toggle.
 */
export async function syncPush(options?: SyncPushOptions): Promise<boolean> {
  if (isIOS() && !isStandalone()) return false;
  if (!supported() || Notification.permission !== "granted" || isOptedOut()) return false;
  if (options?.force) {
    clearPushSyncFingerprint();
  } else if (inflightSync) {
    return inflightSync;
  }

  let run: Promise<boolean> | null = null;
  run = (async () => {
    try {
      const registration = await readyRegistration();
      if (!registration) return false;
      await ensureSubscribed(registration, options);
      return true;
    } catch {
      /* next launch or resume tries again */
      return false;
    } finally {
      if (inflightSync === run) {
        inflightSync = null;
      }
    }
  })();

  inflightSync = run;
  return run;
}
