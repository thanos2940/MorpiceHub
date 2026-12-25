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

interface MemoizedOwnerId {
  storage: Storage;
  raw: string | null;
  ownerId: number | null;
}

interface PendingConversationsWrite {
  storage: Storage;
  ownerId: number;
  savedAt: number;
  data: unknown;
}

interface PendingConversationWrite {
  storage: Storage;
  ownerId: number;
  savedAt: number;
  accessedAt: number;
  data: unknown;
}

interface PendingConversationTouch {
  storage: Storage;
  ownerId: number;
  accessedAt: number;
}

/**
 * Memoize parsed API snapshots per storage key + raw JSON + owner so repeated
 * offline reads return stable object references and avoid redundant JSON.parse.
 */
const parsedApiSnapshotCache = new Map<string, MemoizedApiSnapshot>();

/** How often an unchanged response may rewrite its snapshot's `savedAt`. */
const OFFLINE_TOUCH_INTERVAL_MS = 60_000;
const lastSavedAtByKey = new Map<string, number>();

/** Memoized active owner ID keyed by storage reference + raw `USER_KEY` string. */
let memoizedOwnerId: MemoizedOwnerId | null = null;

/** Lazily initialized module-level TextEncoder for UTF-8 byte length checks. */
let sharedTextEncoder: TextEncoder | null | undefined;

/** Coalesced idle write queue for chat snapshots and `CONV_INDEX_KEY` updates. */
const CHAT_WRITE_IDLE_TIMEOUT_MS = 1500;
const CHAT_WRITE_FALLBACK_DELAY_MS = 250;

let pendingConversationsWrite: PendingConversationsWrite | null = null;
const pendingConversationWrites = new Map<number, PendingConversationWrite>();
const pendingConversationTouches = new Map<number, PendingConversationTouch>();
let scheduledChatFlushKind: "idle" | "timeout" | null = null;
let scheduledChatFlushId: number | ReturnType<typeof setTimeout> | null = null;

const boundWindows = new WeakSet<object>();
const boundDocuments = new WeakSet<object>();

function invalidateOwnerIdCache(): void {
  memoizedOwnerId = null;
}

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
  if (sharedTextEncoder === undefined) {
    sharedTextEncoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
  }
  if (sharedTextEncoder !== null) {
    return sharedTextEncoder.encode(str).byteLength;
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
  cancelPendingChatWrites();
  invalidateOwnerIdCache();
  parsedApiSnapshotCache.clear();
  lastSavedAtByKey.clear();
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
}

/** Save a minimal `User` snapshot for cold offline shell boot. */
export function saveOfflineUser(user: User): boolean {
  const storage = getStorage();
  if (!storage) return false;
  const safe = sanitizeUser(user);
  if (!safe) return false;

  const existing = readOfflineUser();
  if (existing && existing.id !== safe.id) {
    cancelPendingChatWrites();
    invalidateOwnerIdCache();
    clearUserScopedEntries(storage);
  } else {
    dropPendingChatWritesForOtherOwner(storage, safe.id);
  }

  let serialized: string;
  try {
    serialized = JSON.stringify({ v: 1, savedAt: Date.now(), data: safe });
  } catch {
    return false;
  }
  const saved = trySetItem(storage, USER_KEY, serialized);
  if (saved) {
    memoizedOwnerId = { storage, raw: serialized, ownerId: safe.id };
    ensureBrowserListeners();
  } else {
    invalidateOwnerIdCache();
  }
  return saved;
}

/** Read the saved `User` snapshot, or `null` if missing/corrupt. */
export function readOfflineUser(): User | null {
  const storage = getStorage();
  if (!storage) return null;
  const parsed = readRawJson<{ v?: number; data?: User }>(storage, USER_KEY);
  if (!parsed || parsed.v !== 1 || !parsed.data) {
    if (parsed !== null) {
      safeRemove(storage, USER_KEY);
      invalidateOwnerIdCache();
    }
    return null;
  }
  const safe = sanitizeUser(parsed.data);
  if (!safe) {
    safeRemove(storage, USER_KEY);
    invalidateOwnerIdCache();
    return null;
  }
  return safe;
}

export function clearOfflineUser(): void {
  cancelPendingChatWrites();
  invalidateOwnerIdCache();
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
  ensureBrowserListeners();
  let raw: string | null;
  try {
    raw = storage.getItem(USER_KEY);
  } catch {
    invalidateOwnerIdCache();
    return null;
  }

  if (
    memoizedOwnerId !== null &&
    memoizedOwnerId.storage === storage &&
    memoizedOwnerId.raw === raw
  ) {
    return memoizedOwnerId.ownerId;
  }

  if (!raw) {
    memoizedOwnerId = { storage, raw: null, ownerId: null };
    return null;
  }

  let parsed: { v?: number; data?: { id?: unknown } } | null = null;
  try {
    parsed = JSON.parse(raw) as { v?: number; data?: { id?: unknown } };
  } catch {
    safeRemove(storage, USER_KEY);
    memoizedOwnerId = { storage, raw: null, ownerId: null };
    return null;
  }

  const ownerId =
    parsed && parsed.v === 1 && parsed.data && typeof parsed.data.id === "number"
      ? parsed.data.id
      : null;
  memoizedOwnerId = { storage, raw, ownerId };
  return ownerId;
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

function pruneStalePendingStorage(storage: Storage): void {
  if (pendingConversationsWrite && pendingConversationsWrite.storage !== storage) {
    pendingConversationsWrite = null;
  }
  for (const [id, entry] of pendingConversationWrites) {
    if (entry.storage !== storage) pendingConversationWrites.delete(id);
  }
  for (const [id, entry] of pendingConversationTouches) {
    if (entry.storage !== storage) pendingConversationTouches.delete(id);
  }
}

function dropPendingChatWritesForOtherOwner(storage: Storage, ownerId: number): void {
  pruneStalePendingStorage(storage);
  if (pendingConversationsWrite && pendingConversationsWrite.ownerId !== ownerId) {
    pendingConversationsWrite = null;
  }
  for (const [id, entry] of pendingConversationWrites) {
    if (entry.ownerId !== ownerId) pendingConversationWrites.delete(id);
  }
  for (const [id, entry] of pendingConversationTouches) {
    if (entry.ownerId !== ownerId) pendingConversationTouches.delete(id);
  }
  if (
    pendingConversationsWrite === null &&
    pendingConversationWrites.size === 0 &&
    pendingConversationTouches.size === 0
  ) {
    cancelScheduledChatFlush();
  }
}

function cancelScheduledChatFlush(): void {
  if (scheduledChatFlushKind === null) return;
  const kind = scheduledChatFlushKind;
  const id = scheduledChatFlushId;
  scheduledChatFlushKind = null;
  scheduledChatFlushId = null;

  if (kind === "idle") {
    if (
      typeof id === "number" &&
      typeof window !== "undefined" &&
      typeof window.cancelIdleCallback === "function"
    ) {
      window.cancelIdleCallback(id);
    }
  } else if (id !== null) {
    clearTimeout(id as ReturnType<typeof setTimeout>);
  }
}

function cancelPendingChatWrites(): void {
  cancelScheduledChatFlush();
  pendingConversationsWrite = null;
  pendingConversationWrites.clear();
  pendingConversationTouches.clear();
}

function handlePageHide(): void {
  flushPendingChatWrites();
}

function handleVisibilityChange(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    flushPendingChatWrites();
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key === null || event.key === USER_KEY) {
    invalidateOwnerIdCache();
    const storage = getStorage();
    const activeOwner = storage ? currentOwnerId(storage) : null;
    if (activeOwner === null || !storage) {
      cancelPendingChatWrites();
    } else {
      dropPendingChatWritesForOtherOwner(storage, activeOwner);
    }
  }
}

function ensureBrowserListeners(): void {
  if (typeof window !== "undefined" && window && typeof window.addEventListener === "function") {
    if (!boundWindows.has(window)) {
      boundWindows.add(window);
      window.addEventListener("storage", handleStorageEvent);
      window.addEventListener("pagehide", handlePageHide);
    }
  }
  if (
    typeof document !== "undefined" &&
    document &&
    typeof document.addEventListener === "function"
  ) {
    if (!boundDocuments.has(document)) {
      boundDocuments.add(document);
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
  }
}

function scheduleChatFlush(): void {
  ensureBrowserListeners();
  if (scheduledChatFlushKind !== null) return;

  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    scheduledChatFlushKind = "idle";
    scheduledChatFlushId = window.requestIdleCallback(
      () => {
        scheduledChatFlushKind = null;
        scheduledChatFlushId = null;
        flushPendingChatWrites();
      },
      { timeout: CHAT_WRITE_IDLE_TIMEOUT_MS },
    );
  } else {
    scheduledChatFlushKind = "timeout";
    const timer: unknown = setTimeout(() => {
      scheduledChatFlushKind = null;
      scheduledChatFlushId = null;
      flushPendingChatWrites();
    }, CHAT_WRITE_FALLBACK_DELAY_MS);
    if (
      timer &&
      typeof timer === "object" &&
      "unref" in timer &&
      typeof (timer as { unref: unknown }).unref === "function"
    ) {
      (timer as { unref: () => void }).unref();
    }
    scheduledChatFlushId = timer as ReturnType<typeof setTimeout>;
  }
}

function writeConversationsSnapshotNow(
  storage: Storage,
  ownerId: number,
  savedAt: number,
  data: unknown,
): boolean {
  const envelope: StoredEnvelope<unknown> = {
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

  return trySetItem(storage, CONVERSATIONS_KEY, serialized);
}

/**
 * Flush all queued chat snapshot writes and LRU index updates immediately.
 * Called automatically on idle callbacks, `pagehide`, `visibilitychange` (hidden),
 * and `removeOfflineConversation`.
 */
export function flushPendingChatWrites(): void {
  cancelScheduledChatFlush();

  const convList = pendingConversationsWrite;
  pendingConversationsWrite = null;

  const convWrites = Array.from(pendingConversationWrites.entries());
  pendingConversationWrites.clear();

  const convTouches = Array.from(pendingConversationTouches.entries());
  pendingConversationTouches.clear();

  if (!convList && convWrites.length === 0 && convTouches.length === 0) {
    return;
  }

  const activeStorage = getStorage();
  if (!activeStorage) return;
  const activeOwner = currentOwnerId(activeStorage);
  if (activeOwner === null) return;

  if (convList && convList.storage === activeStorage && convList.ownerId === activeOwner) {
    writeConversationsSnapshotNow(activeStorage, convList.ownerId, convList.savedAt, convList.data);
  }

  const validWrites = convWrites
    .filter(([, entry]) => entry.storage === activeStorage && entry.ownerId === activeOwner)
    .sort((a, b) => a[1].accessedAt - b[1].accessedAt);

  const validTouches = convTouches.filter(
    ([, entry]) => entry.storage === activeStorage && entry.ownerId === activeOwner,
  );

  if (validWrites.length === 0 && validTouches.length === 0) {
    return;
  }

  let index = readConvIndex(activeStorage);
  let indexDirty = false;

  const writtenIds = new Set(validWrites.map(([id]) => id));
  for (const [id, touch] of validTouches) {
    if (writtenIds.has(id)) continue;
    index = index.filter((entry) => entry.id !== id);
    index.push({ id, accessedAt: touch.accessedAt });
    indexDirty = true;
  }

  for (const [id, item] of validWrites) {
    const envelope: StoredEnvelope<unknown> = {
      v: 1,
      ownerId: item.ownerId,
      savedAt: item.savedAt,
      data: item.data,
    };

    let serialized: string;
    try {
      serialized = JSON.stringify(envelope);
    } catch {
      continue;
    }
    if (byteLength(serialized) > MAX_OFFLINE_ENTRY_BYTES) {
      continue;
    }

    const key = `${CONV_KEY_PREFIX}${id}`;
    index = index.filter((entry) => entry.id !== id);

    while (index.length >= MAX_CACHED_CONVERSATIONS) {
      index = evictOldestConversation(activeStorage, index);
      indexDirty = true;
    }

    let saved = trySetItem(activeStorage, key, serialized);
    if (!saved && index.length > 0) {
      // Quota recovery: evict oldest conversation and retry once.
      index = evictOldestConversation(activeStorage, index);
      indexDirty = true;
      saved = trySetItem(activeStorage, key, serialized);
    }
    if (!saved) {
      continue;
    }

    index.push({ id, accessedAt: item.accessedAt });
    indexDirty = true;
  }

  if (indexDirty) {
    writeConvIndex(activeStorage, index);
  }
}

export function saveOfflineConversations<T>(data: T): boolean {
  const storage = getStorage();
  if (!storage) return false;
  const ownerId = currentOwnerId(storage);
  if (ownerId === null) return false;

  pruneStalePendingStorage(storage);
  pendingConversationsWrite = {
    storage,
    ownerId,
    savedAt: Date.now(),
    data,
  };
  scheduleChatFlush();
  return true;
}

export function readOfflineConversations<T>(): T | null {
  const storage = getStorage();
  if (!storage) return null;

  if (
    pendingConversationsWrite &&
    pendingConversationsWrite.storage === storage &&
    isOwnerMatch(storage, pendingConversationsWrite.ownerId, false)
  ) {
    return pendingConversationsWrite.data as T;
  }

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

  pruneStalePendingStorage(storage);
  const now = Date.now();
  pendingConversationTouches.delete(id);
  pendingConversationWrites.set(id, {
    storage,
    ownerId,
    savedAt: now,
    accessedAt: now,
    data,
  });

  while (pendingConversationWrites.size > MAX_CACHED_CONVERSATIONS) {
    let oldestId: number | null = null;
    let oldestAt = Infinity;
    for (const [entryId, entry] of pendingConversationWrites) {
      if (entry.accessedAt < oldestAt) {
        oldestAt = entry.accessedAt;
        oldestId = entryId;
      }
    }
    if (oldestId === null) break;
    pendingConversationWrites.delete(oldestId);
  }

  scheduleChatFlush();
  return true;
}

export function readOfflineConversation<T>(id: number): T | null {
  if (!Number.isFinite(id)) return null;
  const storage = getStorage();
  if (!storage) return null;

  const pending = pendingConversationWrites.get(id);
  if (pending && pending.storage === storage && isOwnerMatch(storage, pending.ownerId, false)) {
    pending.accessedAt = Date.now();
    scheduleChatFlush();
    return pending.data as T;
  }

  const key = `${CONV_KEY_PREFIX}${id}`;
  const envelope = readRawJson<StoredEnvelope<T>>(storage, key);
  if (!envelope || envelope.v !== 1 || !("data" in envelope)) {
    if (envelope !== null) safeRemove(storage, key);
    return null;
  }
  if (!isOwnerMatch(storage, envelope.ownerId, false)) {
    return null;
  }

  // Defer LRU recency touch to the coalesced idle writer.
  const ownerId = currentOwnerId(storage);
  if (ownerId !== null) {
    pruneStalePendingStorage(storage);
    pendingConversationTouches.set(id, {
      storage,
      ownerId,
      accessedAt: Date.now(),
    });
    scheduleChatFlush();
  }

  return envelope.data;
}

export function removeOfflineConversation(id: number): void {
  if (!Number.isFinite(id)) return;
  pendingConversationWrites.delete(id);
  pendingConversationTouches.delete(id);
  flushPendingChatWrites();

  const storage = getStorage();
  if (!storage) return;
  safeRemove(storage, `${CONV_KEY_PREFIX}${id}`);
  const index = readConvIndex(storage);
  const filtered = index.filter((entry) => entry.id !== id);
  if (filtered.length !== index.length) {
    writeConvIndex(storage, filtered);
  }
}

ensureBrowserListeners();
