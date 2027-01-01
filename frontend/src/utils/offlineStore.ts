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
  /**
   * When the server last confirmed the stored payload. Newer than the
   * envelope's own `savedAt` once an unchanged response moved it forward.
   * Missing on entries written by older versions.
   */
  savedAt?: number;
  ownerId?: number | null;
}

interface MemoizedApiIndex {
  storage: Storage;
  raw: string;
  entries: readonly ApiIndexEntry[];
}

interface PendingApiWrite {
  storage: Storage;
  ownerId: number | null;
  savedAt: number;
  /** The payload as JSON, without its envelope. */
  text: string;
  /**
   * Set when the payload is unchanged since this tab stored it at that time.
   * If that copy is still there, only the index needs writing.
   */
  storedAt?: number;
  /** Parsed from `text` on the first read, so repeated reads share one object. */
  snapshot?: OfflineSnapshot<unknown>;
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
/** When this tab last saved or confirmed each snapshot, queued writes included. */
const lastSavedAtByKey = new Map<string, number>();
/** The envelope `savedAt` of each payload this tab wrote to storage. */
const storedAtByKey = new Map<string, number>();
/** Checked against the raw string on every read, so other tabs' writes are seen. */
let memoizedApiIndex: MemoizedApiIndex | null = null;

/** Memoized active owner ID keyed by storage reference + raw `USER_KEY` string. */
let memoizedOwnerId: MemoizedOwnerId | null = null;

/** Lazily initialized module-level TextEncoder for UTF-8 byte length checks. */
let sharedTextEncoder: TextEncoder | null | undefined;

/** Coalesced idle write queue for API and chat snapshots and their indexes. */
const OFFLINE_WRITE_IDLE_TIMEOUT_MS = 1500;
const OFFLINE_WRITE_FALLBACK_DELAY_MS = 250;

/** Queued API snapshot writes by path; a newer response replaces an older one. */
const pendingApiWrites = new Map<string, PendingApiWrite>();

let pendingConversationsWrite: PendingConversationsWrite | null = null;
const pendingConversationWrites = new Map<number, PendingConversationWrite>();
const pendingConversationTouches = new Map<number, PendingConversationTouch>();
let scheduledFlushKind: "idle" | "timeout" | null = null;
let scheduledFlushId: number | ReturnType<typeof setTimeout> | null = null;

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

/** Drop what this tab remembers about a stored API snapshot. */
function forgetApiSnapshot(key: string): void {
  parsedApiSnapshotCache.delete(key);
  lastSavedAtByKey.delete(key);
  storedAtByKey.delete(key);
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
    forgetApiSnapshot(key);
  }
  // Prune non-public entries from API index.
  const index = readApiIndex(storage).filter((entry) =>
    PUBLIC_API_PATHNAMES.has(extractPathname(entry.path)),
  );
  if (index.length > 0) {
    writeApiIndex(storage, index);
  } else {
    safeRemove(storage, API_INDEX_KEY);
  }
}

/** Wipe every key managed by the offline store. */
export function clearOfflineStore(): void {
  cancelPendingWrites();
  invalidateOwnerIdCache();
  parsedApiSnapshotCache.clear();
  lastSavedAtByKey.clear();
  storedAtByKey.clear();
  memoizedApiIndex = null;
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
    cancelPendingUserWrites();
    invalidateOwnerIdCache();
    clearUserScopedEntries(storage);
  } else {
    dropPendingWritesForOtherOwner(storage, safe.id);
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

function readApiIndex(storage: Storage): readonly ApiIndexEntry[] {
  let raw: string | null;
  try {
    raw = storage.getItem(API_INDEX_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];
  if (memoizedApiIndex?.storage === storage && memoizedApiIndex.raw === raw) {
    return memoizedApiIndex.entries;
  }
  const parsed = readRawJson<unknown>(storage, API_INDEX_KEY);
  if (!Array.isArray(parsed)) return [];
  const entries = parsed.filter(
    (item): item is ApiIndexEntry =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as ApiIndexEntry).path === "string" &&
      typeof (item as ApiIndexEntry).accessedAt === "number",
  );
  memoizedApiIndex = { storage, raw, entries };
  return entries;
}

function writeApiIndex(storage: Storage, entries: readonly ApiIndexEntry[]): void {
  const raw = JSON.stringify(entries);
  if (trySetItem(storage, API_INDEX_KEY, raw)) memoizedApiIndex = { storage, raw, entries };
}

function evictOldestApiEntry(storage: Storage, entries: readonly ApiIndexEntry[]): ApiIndexEntry[] {
  const sorted = [...entries].sort((a, b) => a.accessedAt - b.accessedAt);
  const evicted = sorted.shift();
  if (evicted) {
    const evictedKey = `${API_KEY_PREFIX}${evicted.path}`;
    safeRemove(storage, evictedKey);
    forgetApiSnapshot(evictedKey);
  }
  return sorted;
}

/** Everything in a stored API envelope before its payload. */
function apiEnvelopeHead(ownerId: number | null, savedAt: number): string {
  return `{"v":1,"ownerId":${ownerId},"savedAt":${savedAt},"data":`;
}

/** Matches `apiEnvelopeHead`, so the metadata can be read without parsing the payload. */
const API_ENVELOPE_HEAD_RE = /^\{"v":1,"ownerId":(null|-?\d+),"savedAt":(\d+),"data":/;

/** When the payload stored at `storedAt` was last confirmed by the server. */
function confirmedAt(
  storage: Storage,
  path: string,
  ownerId: number | null,
  storedAt: number,
): number {
  const entry = readApiIndex(storage).find((item) => item.path === path);
  return entry?.savedAt !== undefined && entry.ownerId === ownerId
    ? Math.max(storedAt, entry.savedAt)
    : storedAt;
}

function queueApiWrite(path: string, data: unknown, rawText?: string, storedAt?: number): boolean {
  if (!isOfflineEligiblePath(path)) return false;
  const storage = getStorage();
  if (!storage) return false;

  const isPublic = PUBLIC_API_PATHNAMES.has(extractPathname(path));
  const ownerId = isPublic ? null : currentOwnerId(storage);
  if (!isPublic && ownerId === null) return false;

  let text: string | undefined;
  try {
    text = rawText ?? JSON.stringify(data);
  } catch {
    return false;
  }
  if (text === undefined) return false;
  const savedAt = Date.now();
  // UTF-8 never needs more than three bytes per UTF-16 unit, so small payloads skip encoding.
  const headLength = apiEnvelopeHead(ownerId, savedAt).length + 1;
  if (
    headLength + text.length * 3 > MAX_OFFLINE_ENTRY_BYTES &&
    (headLength + text.length > MAX_OFFLINE_ENTRY_BYTES ||
      headLength + byteLength(text) > MAX_OFFLINE_ENTRY_BYTES)
  ) {
    return false;
  }

  pruneStalePendingStorage(storage);
  pendingApiWrites.delete(path);
  pendingApiWrites.set(path, { storage, ownerId, savedAt, text, storedAt });
  if (pendingApiWrites.size > MAX_OFFLINE_API_ENTRIES) {
    const oldest = pendingApiWrites.keys().next().value;
    if (oldest !== undefined) {
      pendingApiWrites.delete(oldest);
      lastSavedAtByKey.delete(`${API_KEY_PREFIX}${oldest}`);
    }
  }
  lastSavedAtByKey.set(`${API_KEY_PREFIX}${path}`, savedAt);
  scheduleFlush();
  return true;
}

/**
 * Queue a GET response to be stored once the browser is idle. Reads see it
 * straight away. Pass the response body as `rawText` when it is at hand, so
 * it isn't serialized again.
 */
export function saveOfflineApiResponse<T>(path: string, data: T, rawText?: string): boolean {
  return queueApiWrite(path, data, rawText);
}

/**
 * The server just confirmed that `data` is unchanged. Move the snapshot's
 * `savedAt` forward so "Updated 12 min ago" and the 24-hour expiry stay
 * truthful, but write at most once a minute: polls run every few seconds.
 * While the stored payload is still the one this tab wrote, that only
 * touches the index.
 */
export function touchOfflineApiResponse<T>(path: string, data: T, rawText?: string): void {
  const key = `${API_KEY_PREFIX}${path}`;
  const lastSavedAt = lastSavedAtByKey.get(key);
  if (lastSavedAt !== undefined && Date.now() - lastSavedAt < OFFLINE_TOUCH_INTERVAL_MS) return;
  const pending = pendingApiWrites.get(path);
  queueApiWrite(path, data, rawText, pending ? pending.storedAt : storedAtByKey.get(key));
}

function flushPendingApiWrites(): void {
  if (pendingApiWrites.size === 0) return;
  const writes = Array.from(pendingApiWrites);
  pendingApiWrites.clear();

  const storage = getStorage();
  if (!storage) return;
  const activeOwner = currentOwnerId(storage);

  let index = readApiIndex(storage);
  let indexDirty = false;
  for (const [path, item] of writes) {
    if (item.storage !== storage) continue;
    if (item.ownerId !== null && item.ownerId !== activeOwner) continue;

    const key = `${API_KEY_PREFIX}${path}`;
    const entry: ApiIndexEntry = {
      path,
      accessedAt: item.savedAt,
      savedAt: item.savedAt,
      ownerId: item.ownerId,
    };
    const others = index.filter((other) => other.path !== path);

    if (item.storedAt !== undefined) {
      let stored: string | null = null;
      try {
        stored = storage.getItem(key);
      } catch {
        // Write the whole snapshot below.
      }
      if (stored?.startsWith(apiEnvelopeHead(item.ownerId, item.storedAt))) {
        index = [...others, entry];
        indexDirty = true;
        continue;
      }
    }

    const serialized = `${apiEnvelopeHead(item.ownerId, item.savedAt)}${item.text}}`;
    let kept = others;
    while (kept.length >= MAX_OFFLINE_API_ENTRIES) {
      kept = evictOldestApiEntry(storage, kept);
    }
    let saved = trySetItem(storage, key, serialized);
    if (!saved && kept.length > 0) {
      // Quota recovery: evict oldest API entry and retry once.
      kept = evictOldestApiEntry(storage, kept);
      saved = trySetItem(storage, key, serialized);
    }
    if (!saved) {
      // Any older copy is still there, so keep its entry, and let the next
      // unchanged response try again.
      const previous = index.find((other) => other.path === path);
      if (kept.length !== others.length) {
        index = previous ? [...kept, previous] : kept;
        indexDirty = true;
      }
      lastSavedAtByKey.delete(key);
      continue;
    }

    storedAtByKey.set(key, item.savedAt);
    // Keep handing out the object that queued reads already returned.
    if (item.snapshot) {
      parsedApiSnapshotCache.set(key, {
        storage,
        raw: serialized,
        ownerId: item.ownerId,
        snapshot: item.snapshot,
      });
    } else {
      parsedApiSnapshotCache.delete(key);
    }
    index = [...kept, entry];
    indexDirty = true;
  }
  if (indexDirty) writeApiIndex(storage, index);
}

/** The queued write for `path` if the current user may read it. */
function readablePendingApiWrite(storage: Storage, path: string): PendingApiWrite | null {
  const pending = pendingApiWrites.get(path);
  if (!pending || pending.storage !== storage) return null;
  return isOwnerMatch(storage, pending.ownerId, true) ? pending : null;
}

function removeExpiredApiSnapshot(storage: Storage, path: string): void {
  const key = `${API_KEY_PREFIX}${path}`;
  pendingApiWrites.delete(path);
  safeRemove(storage, key);
  forgetApiSnapshot(key);
}

/** When `path` was last confirmed by the server, without parsing its payload. */
export function readOfflineApiSavedAt(
  path: string,
  maxAgeMs: number = MAX_OFFLINE_API_AGE_MS,
): number | null {
  if (!isOfflineEligiblePath(path)) return null;
  const storage = getStorage();
  if (!storage) return null;

  let savedAt = readablePendingApiWrite(storage, path)?.savedAt;
  if (savedAt === undefined) {
    let raw: string | null;
    try {
      raw = storage.getItem(`${API_KEY_PREFIX}${path}`);
    } catch {
      return null;
    }
    if (!raw) return null;
    const head = API_ENVELOPE_HEAD_RE.exec(raw);
    // Not written by this store's format: let the full read validate or remove it.
    if (!head) return readOfflineApiSnapshot(path, maxAgeMs)?.savedAt ?? null;
    const ownerId = head[1] === "null" ? null : Number(head[1]);
    const isPublic = PUBLIC_API_PATHNAMES.has(extractPathname(path));
    if (!isOwnerMatch(storage, ownerId, isPublic)) return null;
    savedAt = confirmedAt(storage, path, ownerId, Number(head[2]));
  }
  if (Date.now() - savedAt > maxAgeMs) {
    removeExpiredApiSnapshot(storage, path);
    return null;
  }
  return savedAt;
}

export function readOfflineApiSnapshot<T>(
  path: string,
  maxAgeMs: number = MAX_OFFLINE_API_AGE_MS,
): OfflineSnapshot<T> | null {
  if (!isOfflineEligiblePath(path)) return null;
  const storage = getStorage();
  if (!storage) return null;

  const key = `${API_KEY_PREFIX}${path}`;
  const pending = readablePendingApiWrite(storage, path);
  if (pending) {
    if (Date.now() - pending.savedAt > maxAgeMs) {
      removeExpiredApiSnapshot(storage, path);
      return null;
    }
    // Parsed afresh rather than sharing the live response: api.ts marks what
    // it serves offline, and the live object must not carry that mark.
    pending.snapshot ??= { data: JSON.parse(pending.text), savedAt: pending.savedAt };
    return pending.snapshot as OfflineSnapshot<T>;
  }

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
    const savedAt = confirmedAt(storage, path, cached.ownerId, cached.snapshot.savedAt);
    if (now - savedAt > maxAgeMs) {
      removeExpiredApiSnapshot(storage, path);
      return null;
    }
    if (savedAt !== cached.snapshot.savedAt) {
      cached.snapshot = { data: cached.snapshot.data, savedAt };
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

  const savedAt = confirmedAt(storage, path, envelope.ownerId, envelope.savedAt);
  if (now - savedAt > maxAgeMs) {
    removeExpiredApiSnapshot(storage, path);
    return null;
  }

  const snapshot: OfflineSnapshot<T> = { data: envelope.data, savedAt };
  parsedApiSnapshotCache.set(key, {
    storage,
    raw,
    ownerId: envelope.ownerId,
    snapshot,
  });
  return snapshot;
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
  for (const [path, entry] of pendingApiWrites) {
    if (entry.storage !== storage) pendingApiWrites.delete(path);
  }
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

/** Drop queued API writes that belong to an account other than `ownerId`. */
function dropPendingApiWrites(ownerId: number | null): void {
  for (const [path, entry] of pendingApiWrites) {
    if (entry.ownerId === null || entry.ownerId === ownerId) continue;
    pendingApiWrites.delete(path);
    lastSavedAtByKey.delete(`${API_KEY_PREFIX}${path}`);
  }
}

function dropPendingWritesForOtherOwner(storage: Storage, ownerId: number): void {
  pruneStalePendingStorage(storage);
  dropPendingApiWrites(ownerId);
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
    pendingApiWrites.size === 0 &&
    pendingConversationsWrite === null &&
    pendingConversationWrites.size === 0 &&
    pendingConversationTouches.size === 0
  ) {
    cancelScheduledFlush();
  }
}

function cancelScheduledFlush(): void {
  if (scheduledFlushKind === null) return;
  const kind = scheduledFlushKind;
  const id = scheduledFlushId;
  scheduledFlushKind = null;
  scheduledFlushId = null;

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

/** Drop every queued write that belongs to an account; public ones stay queued. */
function cancelPendingUserWrites(): void {
  dropPendingApiWrites(null);
  pendingConversationsWrite = null;
  pendingConversationWrites.clear();
  pendingConversationTouches.clear();
  if (pendingApiWrites.size === 0) cancelScheduledFlush();
}

function cancelPendingWrites(): void {
  pendingApiWrites.clear();
  cancelPendingUserWrites();
}

function handlePageHide(): void {
  flushPendingOfflineWrites();
}

function handleVisibilityChange(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    flushPendingOfflineWrites();
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key === null || event.key === USER_KEY) {
    invalidateOwnerIdCache();
    const storage = getStorage();
    const activeOwner = storage ? currentOwnerId(storage) : null;
    if (!storage) {
      cancelPendingWrites();
    } else if (activeOwner === null) {
      cancelPendingUserWrites();
    } else {
      dropPendingWritesForOtherOwner(storage, activeOwner);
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

function scheduleFlush(): void {
  ensureBrowserListeners();
  if (scheduledFlushKind !== null) return;

  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    scheduledFlushKind = "idle";
    scheduledFlushId = window.requestIdleCallback(
      () => {
        scheduledFlushKind = null;
        scheduledFlushId = null;
        flushPendingOfflineWrites();
      },
      { timeout: OFFLINE_WRITE_IDLE_TIMEOUT_MS },
    );
  } else {
    scheduledFlushKind = "timeout";
    const timer: unknown = setTimeout(() => {
      scheduledFlushKind = null;
      scheduledFlushId = null;
      flushPendingOfflineWrites();
    }, OFFLINE_WRITE_FALLBACK_DELAY_MS);
    if (
      timer &&
      typeof timer === "object" &&
      "unref" in timer &&
      typeof (timer as { unref: unknown }).unref === "function"
    ) {
      (timer as { unref: () => void }).unref();
    }
    scheduledFlushId = timer as ReturnType<typeof setTimeout>;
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
 * Write every queued API and chat snapshot now. Runs by itself when the
 * browser is idle, and when the page is hidden or closed.
 */
export function flushPendingOfflineWrites(): void {
  cancelScheduledFlush();
  flushPendingApiWrites();
  flushPendingChatWrites();
}

/** Write only the queued chat snapshots and LRU index updates now. */
export function flushPendingChatWrites(): void {
  if (pendingApiWrites.size === 0) cancelScheduledFlush();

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
  scheduleFlush();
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

  scheduleFlush();
  return true;
}

export function readOfflineConversation<T>(id: number): T | null {
  if (!Number.isFinite(id)) return null;
  const storage = getStorage();
  if (!storage) return null;

  const pending = pendingConversationWrites.get(id);
  if (pending && pending.storage === storage && isOwnerMatch(storage, pending.ownerId, false)) {
    pending.accessedAt = Date.now();
    scheduleFlush();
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
    scheduleFlush();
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
