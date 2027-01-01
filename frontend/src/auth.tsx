import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router-dom";

import {
  api,
  ApiError,
  clearApiCache,
  emitConnectivityRecovery,
  NetworkError,
  RequestTimeoutError,
  subscribeApiTransport,
  type User,
} from "./api";
import { useReconnectCheck } from "./hooks/useReconnectCheck";
import type { SupportedLocale } from "./i18n";
import {
  clearOfflineStore,
  clearPendingLocale,
  isSupportedLocale,
  readOfflineUser,
  readPendingLocale,
  saveOfflineUser,
  savePendingLocale,
} from "./utils/offlineStore";
import { clearPushSyncFingerprint } from "./utils/push";
import { clearReturnPath, saveReturnPath } from "./utils/returnPath";

export const SIGNED_IN_HINT_KEY = "morpice_signed_in_hint";

export function hasSignedInHint(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(SIGNED_IN_HINT_KEY) === "1";
  } catch {
    return false;
  }
}

export function setSignedInHint(signedIn: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (signedIn) {
      localStorage.setItem(SIGNED_IN_HINT_KEY, "1");
    } else {
      localStorage.removeItem(SIGNED_IN_HINT_KEY);
    }
  } catch {
    // Private mode or blocked storage — fall back to unhinted auth flow.
  }
}

interface AuthState {
  user: User | null;
  loading: boolean;
  /** The last call to the hub never reached it. Surfaced as a banner. */
  offline: boolean;
  /** The active session expired mid-use. Keeps the shell mounted for in-place re-auth. */
  sessionExpired: boolean;
  /** A locale change made while offline is queued to sync once connectivity returns. */
  pendingLocaleSync: boolean;
  /** An online or reconnect locale sync failed for a non-network reason. */
  localeSyncFailed: boolean;
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
  requireSignIn: () => void;
  setLocale: (locale: string) => Promise<boolean>;
}

function isSameUser(a: User | null, b: User): boolean {
  return (
    a !== null &&
    a.id === b.id &&
    a.username === b.username &&
    a.email === b.email &&
    a.avatar_url === b.avatar_url &&
    a.role === b.role &&
    a.locale === b.locale &&
    a.can_request === b.can_request
  );
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [offline, setOffline] = useState(
    () => typeof navigator !== "undefined" && navigator.onLine === false,
  );
  const [user, setUser] = useState<User | null>(() =>
    hasSignedInHint() ? readOfflineUser() : null,
  );
  // When returning with a cached user snapshot (online or offline), mount the
  // shell immediately instead of blocking on the boot screen while refresh()
  // revalidates GET /api/auth/me in the background.
  const [loading, setLoading] = useState(() => user === null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [pendingLocaleSync, setPendingLocaleSync] = useState<boolean>(() => {
    if (!user) return false;
    const pending = readPendingLocale(user.id);
    return Boolean(pending && pending !== user.locale);
  });
  const [localeSyncFailed, setLocaleSyncFailed] = useState(false);
  const { i18n } = useTranslation();
  const location = useLocation();
  const activeRouteRef = useRef(`${location.pathname}${location.search}`);
  activeRouteRef.current = `${location.pathname}${location.search}`;
  const offlineRef = useRef(offline);
  const sessionExpiredRef = useRef(sessionExpired);
  const userRef = useRef<User | null>(user);
  userRef.current = user;
  const pendingLocaleRef = useRef<{ userId: number; locale: SupportedLocale } | null>(null);
  /** Bumped by every language pick, so slower responses can tell they are stale. */
  const localeReqRef = useRef(0);
  const refreshesInFlightRef = useRef(0);
  const replayingLocaleRef = useRef(false);

  useEffect(() => {
    if (!user) return;
    const pending = readPendingLocale(user.id);
    if (pending && pending !== user.locale) {
      pendingLocaleRef.current = { userId: user.id, locale: pending };
      if (i18n.language !== pending) {
        void i18n.changeLanguage(pending);
      }
    }
  }, [i18n, user]);

  const refresh = useCallback(async () => {
    const recoveringFromOffline = offlineRef.current;
    const recoveringFromSessionExpiry = sessionExpiredRef.current;
    const startReqId = localeReqRef.current;
    refreshesInFlightRef.current += 1;
    try {
      let me = await api.me();
      const current = userRef.current;
      // A language picked while /auth/me was in flight is newer than its answer.
      const pickedDuringRefresh = localeReqRef.current !== startReqId;
      if (pickedDuringRefresh && current?.id === me.id) {
        me = { ...me, locale: current.locale };
      }
      setSignedInHint(true);
      sessionExpiredRef.current = false;
      saveOfflineUser(me);
      setSessionExpired(false);
      offlineRef.current = false;
      setOffline(false);

      const storedPending = readPendingLocale(me.id);
      const memoryPending =
        pendingLocaleRef.current && pendingLocaleRef.current.userId === me.id
          ? pendingLocaleRef.current.locale
          : null;
      const pendingLocale = storedPending ?? memoryPending;

      let activeUser = me;
      let desiredLocale: string | null = pickedDuringRefresh ? null : me.locale;
      let superseded = false;

      if (pendingLocale) {
        if (pendingLocale === me.locale) {
          clearPendingLocale();
          pendingLocaleRef.current = null;
          setPendingLocaleSync(false);
          setLocaleSyncFailed(false);
        } else {
          const replayReqId = localeReqRef.current;
          replayingLocaleRef.current = true;
          try {
            const updated = await api.setLocale(pendingLocale);
            superseded = localeReqRef.current !== replayReqId;
            if (!superseded) {
              activeUser = updated;
              desiredLocale = updated.locale;
              saveOfflineUser(updated);
              clearPendingLocale();
              pendingLocaleRef.current = null;
              setPendingLocaleSync(false);
              setLocaleSyncFailed(false);
            }
          } catch (syncError) {
            if (syncError instanceof ApiError && syncError.status === 401) {
              throw syncError;
            }
            superseded = localeReqRef.current !== replayReqId;
            // Keep the user's chosen language active locally instead of reverting to me.locale.
            desiredLocale = pendingLocale;
            if (syncError instanceof NetworkError) {
              offlineRef.current = true;
              setOffline(true);
              if (!superseded) {
                savePendingLocale(me.id, pendingLocale);
                pendingLocaleRef.current = { userId: me.id, locale: pendingLocale };
                setPendingLocaleSync(true);
                setLocaleSyncFailed(false);
              }
            } else if (!superseded) {
              clearPendingLocale();
              pendingLocaleRef.current = null;
              setPendingLocaleSync(false);
              setLocaleSyncFailed(true);
            }
          } finally {
            replayingLocaleRef.current = false;
          }
        }
      } else {
        pendingLocaleRef.current = null;
        setPendingLocaleSync(false);
      }

      // A language picked during the replay owns the user, the cached copy and
      // the UI language from here on.
      if (superseded) desiredLocale = null;
      else setUser((prev) => (isSameUser(prev, activeUser) ? prev : activeUser));
      if (!offlineRef.current) {
        if (recoveringFromOffline || recoveringFromSessionExpiry) {
          emitConnectivityRecovery();
        }
      }
      // The account's saved language wins over the browser default unless a
      // pending offline choice is being preserved.
      if (desiredLocale && desiredLocale !== i18n.language) {
        await i18n.changeLanguage(desiredLocale);
      }
    } catch (error) {
      // Only the server actually rejecting us ends the session. A dropped
      // connection says nothing about whether the cookie is still good, and
      // clearing the user over it stranded people on the sign-in screen
      // holding a perfectly valid session.
      if (error instanceof NetworkError) {
        offlineRef.current = true;
        setOffline(true);
        if (!userRef.current && hasSignedInHint()) {
          const cachedUser = readOfflineUser();
          if (cachedUser) {
            userRef.current = cachedUser;
            setUser(cachedUser);
            const pendingLocale = readPendingLocale(cachedUser.id);
            const hasPending = Boolean(pendingLocale && pendingLocale !== cachedUser.locale);
            pendingLocaleRef.current =
              hasPending && pendingLocale ? { userId: cachedUser.id, locale: pendingLocale } : null;
            setPendingLocaleSync(hasPending);
            const effectiveLocale = pendingLocale ?? cachedUser.locale;
            if (effectiveLocale && effectiveLocale !== i18n.language) {
              void i18n.changeLanguage(effectiveLocale);
            }
          } else {
            saveReturnPath(activeRouteRef.current);
          }
        } else if (userRef.current) {
          const pendingLocale = readPendingLocale(userRef.current.id);
          if (pendingLocale && pendingLocale !== userRef.current.locale) {
            pendingLocaleRef.current = { userId: userRef.current.id, locale: pendingLocale };
            setPendingLocaleSync(true);
            if (i18n.language !== pendingLocale) {
              void i18n.changeLanguage(pendingLocale);
            }
          }
        }
      } else if (error instanceof RequestTimeoutError) {
        // A timed-out /auth/me check does not mean the session expired or the
        // whole hub is offline. Keep the active session intact without forcing
        // sign-out or setting global offline to true. If we already were
        // offline, stay so and let the reconnect check below try again.
        if (offlineRef.current) setOffline(true);
      } else if (error instanceof ApiError && error.status === 401) {
        clearOfflineStore();
        pendingLocaleRef.current = null;
        setPendingLocaleSync(false);
        setLocaleSyncFailed(false);
        setSignedInHint(false);
        offlineRef.current = false;
        setOffline(false);
        if (userRef.current) {
          saveReturnPath(activeRouteRef.current);
          sessionExpiredRef.current = true;
          setSessionExpired(true);
        } else {
          setUser(null);
        }
        if (recoveringFromOffline) {
          emitConnectivityRecovery();
        }
      } else {
        // A 5xx is the hub misbehaving, not the session expiring. Keep
        // whoever is signed in and let the next call settle it.
        offlineRef.current = false;
        setOffline(false);
        // The hub answers again, so let paused views resume.
        if (recoveringFromOffline) emitConnectivityRecovery();
      }
    } finally {
      refreshesInFlightRef.current -= 1;
      setLoading(false);
    }
  }, [i18n]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const onOffline = () => {
      offlineRef.current = true;
      setOffline(true);
    };
    const onOnline = () => {
      setOffline(false);
      void refresh();
    };
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);

    const unsubscribe = subscribeApiTransport((event) => {
      if (event.type === "offline") {
        offlineRef.current = true;
        setOffline(true);
      } else if (event.type === "online") {
        // Any answered call proves the hub is back, so send a queued language
        // now: the browser "online" event never fires when only the hub was
        // down. The refresh's own calls also land here, hence the guard. It
        // starts before the flag clears so it still announces the recovery.
        if (pendingLocaleRef.current && refreshesInFlightRef.current === 0) {
          void refresh();
        }
        offlineRef.current = false;
        setOffline(false);
      } else if (event.type === "unauthorized") {
        offlineRef.current = false;
        clearPendingLocale();
        pendingLocaleRef.current = null;
        setPendingLocaleSync(false);
        setLocaleSyncFailed(false);
        if (userRef.current) {
          saveReturnPath(activeRouteRef.current);
          setSignedInHint(false);
          sessionExpiredRef.current = true;
          setSessionExpired(true);
          setOffline(false);
        } else {
          setOffline(false);
        }
      }
    });

    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
      unsubscribe();
    };
  }, [refresh]);

  useReconnectCheck(offline, refresh);

  const requireSignIn = useCallback(() => {
    saveReturnPath(activeRouteRef.current);
    clearApiCache();
    setSignedInHint(false);
    pendingLocaleRef.current = null;
    setPendingLocaleSync(false);
    setLocaleSyncFailed(false);
    sessionExpiredRef.current = true;
    setSessionExpired(true);
    setUser(null);
    clearPushSyncFingerprint();
    offlineRef.current = false;
    setOffline(false);
  }, []);

  const signOut = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // Signing out must always work locally. If the request never landed the
      // cookie may outlive this, but leaving someone stuck in a session they
      // asked to leave is the worse failure.
    } finally {
      clearApiCache();
      setSignedInHint(false);
      pendingLocaleRef.current = null;
      setPendingLocaleSync(false);
      setLocaleSyncFailed(false);
      sessionExpiredRef.current = false;
      setSessionExpired(false);
      clearReturnPath();
      clearPushSyncFingerprint();
      setUser(null);
    }
  }, []);

  const setLocale = useCallback(
    async (locale: string): Promise<boolean> => {
      // Switch the UI first so the tap feels instant, then persist.
      await i18n.changeLanguage(locale);
      if (!user) return true;

      const reqId = ++localeReqRef.current;
      setLocaleSyncFailed(false);

      // Switching back to the server-saved locale resolves any pending change,
      // unless that change is already on its way to the server.
      if (locale === user.locale && !replayingLocaleRef.current) {
        clearPendingLocale();
        pendingLocaleRef.current = null;
        setPendingLocaleSync(false);
        return true;
      }

      const isCurrentlyOffline =
        offlineRef.current || (typeof navigator !== "undefined" && navigator.onLine === false);
      if (isCurrentlyOffline) {
        if (isSupportedLocale(locale)) {
          savePendingLocale(user.id, locale);
          pendingLocaleRef.current = { userId: user.id, locale };
          setPendingLocaleSync(true);
        }
        return false;
      }

      // This pick replaces any queued one; don't let the response replay it.
      clearPendingLocale();
      pendingLocaleRef.current = null;

      try {
        const updated = await api.setLocale(locale);
        if (reqId !== localeReqRef.current) return true;
        clearPendingLocale();
        pendingLocaleRef.current = null;
        setPendingLocaleSync(false);
        setLocaleSyncFailed(false);
        userRef.current = updated;
        setUser(updated);
        saveOfflineUser(updated);
        return true;
      } catch (error) {
        if (reqId !== localeReqRef.current) return false;
        if (error instanceof NetworkError) {
          if (isSupportedLocale(locale)) {
            savePendingLocale(user.id, locale);
            pendingLocaleRef.current = { userId: user.id, locale };
            setPendingLocaleSync(true);
          }
          setLocaleSyncFailed(false);
          return false;
        }
        clearPendingLocale();
        pendingLocaleRef.current = null;
        setPendingLocaleSync(false);
        if (!(error instanceof ApiError && error.status === 401)) {
          setLocaleSyncFailed(true);
        }
        // The language still changed on this device, but couldn't sync to the
        // account right now. Return false so callers can show an inline note.
        return false;
      }
    },
    [i18n, user],
  );

  // Persist server-updated user snapshots (e.g. after setLocale) while online.
  useEffect(() => {
    if (user && !offlineRef.current && !sessionExpiredRef.current) {
      saveOfflineUser(user);
    }
  }, [user]);

  const value = useMemo(
    () => ({
      user,
      loading,
      offline,
      sessionExpired,
      pendingLocaleSync,
      localeSyncFailed,
      refresh,
      signOut,
      requireSignIn,
      setLocale,
    }),
    [
      user,
      loading,
      offline,
      sessionExpired,
      pendingLocaleSync,
      localeSyncFailed,
      refresh,
      signOut,
      requireSignIn,
      setLocale,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used inside AuthProvider");
  return context;
}

export function useOptionalAuth(): AuthState | null {
  return useContext(AuthContext);
}
