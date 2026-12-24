/**
 * Safe, versioned `localStorage`-backed offline snapshot store.
 *
 * Stores only non-secret read-only snapshots (minimal user profile, allowlisted
 * GET responses, conversation list, and a bounded LRU of recent conversation
 * details) so a previously signed-in user can cold-boot into the app shell
 * offline and browse cached data.
 *
 * All reads/writes degrade gracefully when `localStorage` is unavailable,
 * blocked (private mode), corrupted, or over quota.
 */

import type { User } from "../api";
import type { SupportedLocale } from "../i18n";

export const OFFLINE_STORE_PREFIX = "morpice_offline_v1:";
export const MAX_CACHED_CONVERSATIONS = 10;
export const MAX_OFFLINE_API_ENTRIES = 40;
export const MAX_OFFLINE_ENTRY_BYTES = 256 * 1024;
/** Maximum age (24 hours) for cached offline API snapshots before expiry. */
export const MAX_OFFLINE_API_AGE_MS = 24 * 60 * 60 * 1000;

export interface OfflineSnapshot<T> {
  data: T;
  savedAt: number;
}

const USER_KEY = `${OFFLINE_STORE_PREFIX}user`;
const PENDING_LOCALE_KEY = `${OFFLINE_STORE_PREFIX}pending_locale`;
const CONVERSATIONS_KEY = `${OFFLINE_STORE_PREFIX}conversations`;
const CONV_KEY_PREFIX = `${OFFLINE_STORE_PREFIX}conv:`;
const CONV_INDEX_KEY = `${OFFLINE_STORE_PREFIX}conv_index`;
const API_KEY_PREFIX = `${OFFLINE_STORE_PREFIX}api:`;
const API_INDEX_KEY = `${OFFLINE_STORE_PREFIX}api_index`;

/** Exact read-only GET pathnames eligible for persistent offline fallback. */
const OFFLINE_ELIGIBLE_API_PATHNAMES = new Set<string>([
  "/config",
  "/requests/me",
  "/requests/leaving-soon",
  "/requests/upcoming",
  "/subtitles/me",
  "/subtitles/recent",
  "/subtitles/unseen",
  "/status/me",
  "/status/downloads",
  "/status/escalations/mine",
  "/status/playback-checkup",
]);

/** Endpoints that are not scoped to a signed-in user account. */
const PUBLIC_API_PATHNAMES = new Set<string>(["/config"]);

interface StoredEnvelope<T> {
  v: 1;
  ownerId: number | null;
  savedAt: number;
  data: T;
}

interface ConvIndexEntry {
  id: number;
  accessedAt: number;
}

interface ApiIndexEntry {
  path: string;
  accessedAt: number;
}

interface MemoizedApiSnapshot {
  storage: Storage;
  raw: string;
  ownerId: number | null;
  snapshot: OfflineSnapshot<unknown>;
}

/**
 * Memoize parsed API snapshots per storage key + raw JSON + owner so repeated
 * offline reads return stable object references and avoid redundant JSON.parse.
 */
const parsedApiSnapshotCache = new Map<string, MemoizedApiSnapshot>();

/** How often an unchanged response may rewrite its snapshot's `savedAt`. */
const OFFLINE_TOUCH_INTERVAL_MS = 60_000;
const lastSavedAtByKey = new Map<string, number>();

function getStorage(): Storage | null {
  try {
    if (typeof globalThis.localStorage === "undefined" || globalThis.localStorage === null) {
      return null;
    }
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function byteLength(str: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str).byteLength;
  }
  return str.length * 2;
}

function safeRemove(storage: Storage, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage removal errors.
  }
}

function readRawJson<T>(storage: Storage, key: string): T | null {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    safeRemove(storage, key);
    return null;
  }
}

function trySetItem(storage: Storage, key: string, value: string): boolean {
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function extractPathname(path: string): string {
  const qIdx = path.indexOf("?");
  return qIdx === -1 ? path : path.slice(0, qIdx);
}

/**
 * Returns true if a GET path is allowed to be persisted for offline reads.
 * Explicitly excludes `/auth/*` and any `force=true` query URLs.
 */
export function isOfflineEligiblePath(path: string): boolean {
  const qIdx = path.indexOf("?");
  const pathname = qIdx === -1 ? path : path.slice(0, qIdx);
  if (pathname.startsWith("/auth/")) return false;
  if (qIdx !== -1) {
    const params = new URLSearchParams(path.slice(qIdx + 1));
    if (params.getAll("force").includes("true")) return false;
  }
  return OFFLINE_ELIGIBLE_API_PATHNAMES.has(pathname);
}

/** Pick only the safe display/profile fields from `User` — never tokens or extra keys. */
function sanitizeUser(user: User): User | null {
  if (!user || typeof user !== "object") return null;
  if (typeof user.id !== "number" || typeof user.username !== "string") return null;
  return {
    id: user.id,
    username: user.username,
    email: typeof user.email === "string" ? user.email : null,
    avatar_url: typeof user.avatar_url === "string" ? user.avatar_url : null,
    role: user.role === "admin" ? "admin" : "user",
    locale: typeof user.locale === "string" ? user.locale : "en",
    can_request: Boolean(user.can_request),
  };
}

function clearUserScopedEntries(storage: Storage): void {
  const toRemove: string[] = [];
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key || !key.startsWith(OFFLINE_STORE_PREFIX)) continue;
      if (key === USER_KEY) continue;
      if (key.startsWith(API_KEY_PREFIX)) {
        const pathname = extractPathname(key.slice(API_KEY_PREFIX.length));
        if (PUBLIC_API_PATHNAMES.has(pathname)) continue;
      }
      if (key === API_INDEX_KEY) continue;
      toRemove.push(key);
    }
  } catch {
    return;
  }
  for (const key of toRemove) {
    safeRemove(storage, key);
    parsedApiSnapshotCache.delete(key);
    lastSavedAtByKey.delete(key);
  }
  // Prune non-public entries from API index.
  const index = readApiIndex(storage).filter((entry) =>
    PUBLIC_API_PATHNAMES.has(extractPathname(entry.path)),
  );
  if (index.length > 0) {
    trySetItem(storage, API_INDEX_KEY, JSON.stringify(index));
  } else {
    safeRemove(storage, API_INDEX_KEY);
  }
}

/** Wipe every key managed by the offline store. */
export function clearOfflineStore(): void {
  const storage = getStorage();
  if (!storage) return;
  const toRemove: string[] = [];
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key && key.startsWith(OFFLINE_STORE_PREFIX)) {
        toRemove.push(key);
      }
    }
  } catch {
    return;
  }
  for (const key of toRemove) {
    safeRemove(storage, key);
  }
  parsedApiSnapshotCache.clear();
  lastSavedAtByKey.clear();
}

/** Save a minimal `User` snapshot for cold offline shell boot. */
export function saveOfflineUser(user: User): boolean {
  const storage = getStorage();
  if (!storage) return false;
  const safe = sanitizeUser(user);
  if (!safe) return false;

  const existing = readOfflineUser();
  if (existing && existing.id !== safe.id) {
    clearUserScopedEntries(storage);
  }

  let serialized: string;
  try {
    serialized = JSON.stringify({ v: 1, savedAt: Date.now(), data: safe });
  } catch {
    return false;
  }
  return trySetItem(storage, USER_KEY, serialized);
}

/** Read the saved `User` snapshot, or `null` if missing/corrupt. */
export function readOfflineUser(): User | null {
  const storage = getStorage();
  if (!storage) return null;
  const parsed = readRawJson<{ v?: number; data?: User }>(storage, USER_KEY);
  if (!parsed || parsed.v !== 1 || !parsed.data) {
    if (parsed !== null) safeRemove(storage, USER_KEY);
    return null;
  }
  const safe = sanitizeUser(parsed.data);
  if (!safe) {
    safeRemove(storage, USER_KEY);
    return null;
  }
  return safe;
}

export function clearOfflineUser(): void {
  const storage = getStorage();
  if (!storage) return;
  safeRemove(storage, USER_KEY);
}

/** Narrow unknown input to one of the two supported hub locales (`el` or `en`). */
export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return value === "en" || value === "el";
}

/**
 * Persist a user-scoped pending locale change made while offline (or when a
 * network error prevented syncing). Stored under `OFFLINE_STORE_PREFIX` so
 * `clearOfflineStore()` and account switches clear stale entries automatically.
 */
export function savePendingLocale(userId: number, locale: string): boolean {
  if (typeof userId !== "number" || !Number.isFinite(userId)) return false;
  if (!isSupportedLocale(locale)) return false;
  const storage = getStorage();
  if (!storage) return false;

  const envelope: StoredEnvelope<SupportedLocale> = {
    v: 1,
    ownerId: userId,
    savedAt: Date.now(),
    data: locale,
  };

  let serialized: string;
  try {
    serialized = JSON.stringify(envelope);
  } catch {
    return false;
  }
  return trySetItem(storage, PENDING_LOCALE_KEY, serialized);
}

/**
 * Read a valid owner-scoped pending locale change, or `null` if missing,
 * corrupt, invalid, or belonging to a different user.
 */
export function readPendingLocale(userId?: number): SupportedLocale | null {
  const storage = getStorage();
  if (!storage) return null;

  const envelope = readRawJson<StoredEnvelope<unknown>>(storage, PENDING_LOCALE_KEY);
  if (!envelope || envelope.v !== 1 || !isSupportedLocale(envelope.data)) {
    if (envelope !== null) safeRemove(storage, PENDING_LOCALE_KEY);
    return null;
  }

  const expectedOwner =
    typeof userId === "number" && Number.isFinite(userId) ? userId : currentOwnerId(storage);
  if (expectedOwner === null || envelope.ownerId !== expectedOwner) {
    return null;
  }

  return envelope.data;
}

export function clearPendingLocale(): void {
  const storage = getStorage();
  if (!storage) return;
  safeRemove(storage, PENDING_LOCALE_KEY);
}

function currentOwnerId(storage: Storage): number | null {
  const parsed = readRawJson<{ v?: number; data?: { id?: unknown } }>(storage, USER_KEY);
  if (parsed && parsed.v === 1 && parsed.data && typeof parsed.data.id === "number") {
    return parsed.data.id;
  }
  return null;
}

function isOwnerMatch(
  storage: Storage,
  envelopeOwnerId: number | null,
  allowPublic: boolean,
): boolean {
  if (allowPublic && envelopeOwnerId === null) return true;
  const activeOwner = currentOwnerId(storage);
  if (activeOwner === null) return false;
  return envelopeOwnerId === activeOwner;
}

// ---------------------------------------------------------------------------
// API response snapshots
// ---------------------------------------------------------------------------

function readApiIndex(storage: Storage): ApiIndexEntry[] {
  const parsed = readRawJson<unknown>(storage, API_INDEX_KEY);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (item): item is ApiIndexEntry =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as ApiIndexEntry).path === "string" &&
      typeof (item as ApiIndexEntry).accessedAt === "number",
  );
}

function writeApiIndex(storage: Storage, entries: ApiIndexEntry[]): void {
  trySetItem(storage, API_INDEX_KEY, JSON.stringify(entries));
}

function evictOldestApiEntry(storage: Storage, entries: ApiIndexEntry[]): ApiIndexEntry[] {
  if (entries.length === 0) return entries;
  const sorted = [...entries].sort((a, b) => a.accessedAt - b.accessedAt);
  const evicted = sorted.shift();
  if (evicted) {
    const evictedKey = `${API_KEY_PREFIX}${evicted.path}`;
    safeRemove(storage, evictedKey);
    parsedApiSnapshotCache.delete(evictedKey);
    lastSavedAtByKey.delete(evictedKey);
  }
  return sorted;
}

export function saveOfflineApiResponse<T>(path: string, data: T): boolean {
  if (!isOfflineEligiblePath(path)) return false;
  const storage = getStorage();
  if (!storage) return false;

  const isPublic = PUBLIC_API_PATHNAMES.has(extractPathname(path));
  const ownerId = isPublic ? null : currentOwnerId(storage);
  if (!isPublic && ownerId === null) return false;

  const savedAt = Date.now();
  const envelope: StoredEnvelope<T> = {
    v: 1,
    ownerId,
    savedAt,
    data,
  };

  let serialized: string;
  try {
    serialized = JSON.stringify(envelope);
  } catch {
    return false;
  }
  if (byteLength(serialized) > MAX_OFFLINE_ENTRY_BYTES) return false;

  const key = `${API_KEY_PREFIX}${path}`;
  let index = readApiIndex(storage).filter((entry) => entry.path !== path);

  while (index.length >= MAX_OFFLINE_API_ENTRIES) {
    index = evictOldestApiEntry(storage, index);
  }

  let saved = trySetItem(storage, key, serialized);
  if (!saved && index.length > 0) {
    // Quota recovery: evict oldest API entry and retry once.
    index = evictOldestApiEntry(storage, index);
    saved = trySetItem(storage, key, serialized);
  }
  if (!saved) return false;

  parsedApiSnapshotCache.delete(key);
  lastSavedAtByKey.set(key, savedAt);
  index.push({ path, accessedAt: savedAt });
  writeApiIndex(storage, index);
  return true;
}

/**
 * The server just confirmed that `data` is unchanged. Move the snapshot's
 * `savedAt` forward so "Updated 12 min ago" and the 24-hour expiry stay
 * truthful, but write at most once a minute: polls run every few seconds.
 */
export function touchOfflineApiResponse<T>(path: string, data: T): void {
  const lastSavedAt = lastSavedAtByKey.get(`${API_KEY_PREFIX}${path}`);
  if (lastSavedAt !== undefined && Date.now() - lastSavedAt < OFFLINE_TOUCH_INTERVAL_MS) return;
  saveOfflineApiResponse(path, data);
}

export function readOfflineApiSnapshot<T>(
  path: string,
  maxAgeMs: number = MAX_OFFLINE_API_AGE_MS,
): OfflineSnapshot<T> | null {
  if (!isOfflineEligiblePath(path)) return null;
  const storage = getStorage();
  if (!storage) return null;

  const key = `${API_KEY_PREFIX}${path}`;
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) {
    parsedApiSnapshotCache.delete(key);
    return null;
  }

  const isPublic = PUBLIC_API_PATHNAMES.has(extractPathname(path));
  const now = Date.now();

  const cached = parsedApiSnapshotCache.get(key);
  if (cached && cached.storage === storage && cached.raw === raw) {
    if (!isOwnerMatch(storage, cached.ownerId, isPublic)) {
      return null;
    }
    if (now - cached.snapshot.savedAt > maxAgeMs) {
      safeRemove(storage, key);
      parsedApiSnapshotCache.delete(key);
      return null;
    }
    return cached.snapshot as OfflineSnapshot<T>;
  }

  let envelope: StoredEnvelope<T>;
  try {
    envelope = JSON.parse(raw) as StoredEnvelope<T>;
  } catch {
    safeRemove(storage, key);
    parsedApiSnapshotCache.delete(key);
    return null;
  }

  if (
    !envelope ||
    envelope.v !== 1 ||
    !("data" in envelope) ||
    typeof envelope.savedAt !== "number" ||
    !Number.isFinite(envelope.savedAt)
  ) {
    safeRemove(storage, key);
    parsedApiSnapshotCache.delete(key);
    return null;
  }

  if (!isOwnerMatch(storage, envelope.ownerId, isPublic)) {
    return null;
  }

  if (now - envelope.savedAt > maxAgeMs) {
    safeRemove(storage, key);
    parsedApiSnapshotCache.delete(key);
    return null;
  }

  const snapshot: OfflineSnapshot<T> = {
    data: envelope.data,
    savedAt: envelope.savedAt,
  };
  parsedApiSnapshotCache.set(key, {
    storage,
    raw,
    ownerId: envelope.ownerId,
    snapshot,
  });
  return snapshot;
}

export function readOfflineApiResponse<T>(
  path: string,
  maxAgeMs: number = MAX_OFFLINE_API_AGE_MS,
): T | null {
  return readOfflineApiSnapshot<T>(path, maxAgeMs)?.data ?? null;
}

export function hasOfflineSnapshot(path: string): boolean {
  return readOfflineApiSnapshot(path) !== null;
}

// ---------------------------------------------------------------------------
// Conversation list & detail snapshots (bounded LRU)
// ---------------------------------------------------------------------------

function readConvIndex(storage: Storage): ConvIndexEntry[] {
  const parsed = readRawJson<unknown>(storage, CONV_INDEX_KEY);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (item): item is ConvIndexEntry =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as ConvIndexEntry).id === "number" &&
      typeof (item as ConvIndexEntry).accessedAt === "number",
  );
}

function writeConvIndex(storage: Storage, entries: ConvIndexEntry[]): void {
  trySetItem(storage, CONV_INDEX_KEY, JSON.stringify(entries));
}

function evictOldestConversation(storage: Storage, entries: ConvIndexEntry[]): ConvIndexEntry[] {
  if (entries.length === 0) return entries;
  const sorted = [...entries].sort((a, b) => a.accessedAt - b.accessedAt);
  const evicted = sorted.shift();
  if (evicted) {
    safeRemove(storage, `${CONV_KEY_PREFIX}${evicted.id}`);
  }
  return sorted;
}

export function saveOfflineConversations<T>(data: T): boolean {
  const storage = getStorage();
  if (!storage) return false;
  const ownerId = currentOwnerId(storage);
  if (ownerId === null) return false;

  const envelope: StoredEnvelope<T> = {
    v: 1,
    ownerId,
    savedAt: Date.now(),
    data,
  };

  let serialized: string;
  try {
    serialized = JSON.stringify(envelope);
  } catch {
    return false;
  }
  if (byteLength(serialized) > MAX_OFFLINE_ENTRY_BYTES) return false;

  return trySetItem(storage, CONVERSATIONS_KEY, serialized);
}

export function readOfflineConversations<T>(): T | null {
  const storage = getStorage();
  if (!storage) return null;

  const envelope = readRawJson<StoredEnvelope<T>>(storage, CONVERSATIONS_KEY);
  if (!envelope || envelope.v !== 1 || !("data" in envelope)) {
    if (envelope !== null) safeRemove(storage, CONVERSATIONS_KEY);
    return null;
  }
  if (!isOwnerMatch(storage, envelope.ownerId, false)) {
    return null;
  }
  return envelope.data;
}

export function saveOfflineConversation<T>(id: number, data: T): boolean {
  if (!Number.isFinite(id)) return false;
  const storage = getStorage();
  if (!storage) return false;
  const ownerId = currentOwnerId(storage);
  if (ownerId === null) return false;

  const envelope: StoredEnvelope<T> = {
    v: 1,
    ownerId,
    savedAt: Date.now(),
    data,
  };

  let serialized: string;
  try {
    serialized = JSON.stringify(envelope);
  } catch {
    return false;
  }
  if (byteLength(serialized) > MAX_OFFLINE_ENTRY_BYTES) return false;

  const key = `${CONV_KEY_PREFIX}${id}`;
  let index = readConvIndex(storage).filter((entry) => entry.id !== id);

  while (index.length >= MAX_CACHED_CONVERSATIONS) {
    index = evictOldestConversation(storage, index);
  }

  let saved = trySetItem(storage, key, serialized);
  if (!saved && index.length > 0) {
    index = evictOldestConversation(storage, index);
    saved = trySetItem(storage, key, serialized);
  }
  if (!saved) return false;

  index.push({ id, accessedAt: Date.now() });
  writeConvIndex(storage, index);
  return true;
}

export function readOfflineConversation<T>(id: number): T | null {
  if (!Number.isFinite(id)) return null;
  const storage = getStorage();
  if (!storage) return null;

  const key = `${CONV_KEY_PREFIX}${id}`;
  const envelope = readRawJson<StoredEnvelope<T>>(storage, key);
  if (!envelope || envelope.v !== 1 || !("data" in envelope)) {
    if (envelope !== null) safeRemove(storage, key);
    return null;
  }
  if (!isOwnerMatch(storage, envelope.ownerId, false)) {
    return null;
  }

  // Touch LRU recency on read.
  const index = readConvIndex(storage).filter((entry) => entry.id !== id);
  index.push({ id, accessedAt: Date.now() });
  writeConvIndex(storage, index);

  return envelope.data;
}

export function removeOfflineConversation(id: number): void {
  if (!Number.isFinite(id)) return;
  const storage = getStorage();
  if (!storage) return;
  safeRemove(storage, `${CONV_KEY_PREFIX}${id}`);
  const index = readConvIndex(storage).filter((entry) => entry.id !== id);
  writeConvIndex(storage, index);
}
