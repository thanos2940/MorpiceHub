import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { api, ApiError, clearApiCache, NetworkError, type User } from "./api";
import { initI18n, useTranslation } from "./i18n";

interface AuthState {
  user: User | null;
  loading: boolean;
  /** The last call to the hub never reached it. Surfaced as a banner. */
  offline: boolean;
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
  setLocale: (locale: string) => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState(false);
  const { i18n } = useTranslation();

  const refresh = useCallback(async () => {
    const i18nReady = initI18n().catch(() => undefined);
    try {
      const me = await api.me();
      setUser(me);
      setOffline(false);
      // The account's saved language wins over the local hint / default.
      if (me.locale && me.locale !== i18n.language) {
        await i18n.changeLanguage(me.locale);
      } else {
        await i18nReady;
      }
    } catch (error) {
      await i18nReady;
      // Only the server actually rejecting us ends the session. A dropped
      // connection says nothing about whether the cookie is still good, and
      // clearing the user over it stranded people on the sign-in screen
      // holding a perfectly valid session.
      if (error instanceof NetworkError) {
        setOffline(true);
      } else if (error instanceof ApiError && error.status === 401) {
        setUser(null);
        setOffline(false);
      } else {
        // A 5xx is the hub misbehaving, not the session expiring. Keep
        // whoever is signed in and let the next call settle it.
        setOffline(false);
      }
    } finally {
      setLoading(false);
    }
  }, [i18n]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const signOut = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // Signing out must always work locally. If the request never landed the
      // cookie may outlive this, but leaving someone stuck in a session they
      // asked to leave is the worse failure.
    } finally {
      clearApiCache();
      setUser(null);
    }
  }, []);

  const setLocale = useCallback(
    async (locale: string) => {
      // Switch the UI first so the tap feels instant, then persist.
      await i18n.changeLanguage(locale);
      if (!user) return;
      try {
        setUser(await api.setLocale(locale));
      } catch {
        // The language still changed on screen; it just will not survive a
        // reload. Not worth an error dialog over a preference.
      }
    },
    [i18n, user],
  );

  const value = useMemo(
    () => ({ user, loading, offline, refresh, signOut, setLocale }),
    [user, loading, offline, refresh, signOut, setLocale],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used inside AuthProvider");
  return context;
}
