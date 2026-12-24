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
import { clearOfflineStore, readOfflineUser, saveOfflineUser } from "./utils/offlineStore";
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
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
  requireSignIn: () => void;
  setLocale: (locale: string) => Promise<boolean>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [offline, setOffline] = useState(
    () => typeof navigator !== "undefined" && navigator.onLine === false,
  );
  const [user, setUser] = useState<User | null>(() => {
    if (
      typeof navigator !== "undefined" &&
      navigator.onLine === false &&
      hasSignedInHint()
    ) {
      return readOfflineUser();
    }
    return null;
  });
  const [loading, setLoading] = useState(() => {
    // When cold-booting offline with a cached user snapshot, mount the shell
    // immediately instead of blocking on the boot screen while refresh() runs.
    if (
      typeof navigator !== "undefined" &&
      navigator.onLine === false &&
      hasSignedInHint() &&
      readOfflineUser() !== null
    ) {
      return false;
    }
    return true;
  });
  const [sessionExpired, setSessionExpired] = useState(false);
  const { i18n } = useTranslation();
  const location = useLocation();
  const activeRouteRef = useRef(`${location.pathname}${location.search}`);
  activeRouteRef.current = `${location.pathname}${location.search}`;
  const offlineRef = useRef(offline);
  const sessionExpiredRef = useRef(sessionExpired);
  const userRef = useRef<User | null>(user);
  userRef.current = user;

  const refresh = useCallback(async () => {
    const recoveringFromOffline = offlineRef.current;
    const recoveringFromSessionExpiry = sessionExpiredRef.current;
    try {
      const me = await api.me();
      setUser(me);
      setSignedInHint(true);
      sessionExpiredRef.current = false;
      saveOfflineUser(me);
      setSessionExpired(false);
      offlineRef.current = false;
      setOffline(false);
      if (recoveringFromOffline || recoveringFromSessionExpiry) {
        emitConnectivityRecovery();
      }
      // The account's saved language wins over the browser default.
      if (me.locale && me.locale !== i18n.language) {
        await i18n.changeLanguage(me.locale);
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
            if (cachedUser.locale && cachedUser.locale !== i18n.language) {
              void i18n.changeLanguage(cachedUser.locale);
            }
          } else {
            saveReturnPath(activeRouteRef.current);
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
        offlineRef.current = false;
        setOffline(false);
      } else if (event.type === "unauthorized") {
        offlineRef.current = false;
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
      try {
        setUser(await api.setLocale(locale));
        return true;
      } catch {
        // The language still changed on this device, but couldn't sync to the
        // account right now. Return false so callers can show an inline note.
        return false;
      }
    },
    [i18n, user],
  );

  // Persist server-updated user snapshots (e.g. after setLocale) while online.
  useEffect(() => {
    if (user && !offlineRef.current) {
      saveOfflineUser(user);
    }
  }, [user]);

  const value = useMemo(
    () => ({ user, loading, offline, sessionExpired, refresh, signOut, requireSignIn, setLocale }),
    [user, loading, offline, sessionExpired, refresh, signOut, requireSignIn, setLocale],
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
