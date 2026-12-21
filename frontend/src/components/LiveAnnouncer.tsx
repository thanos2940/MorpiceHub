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

export type LivePoliteness = "polite" | "assertive";

export interface LiveAnnouncerContextValue {
  announce: (message: string, politeness?: LivePoliteness) => void;
}

const noopAnnouncer: LiveAnnouncerContextValue = {
  announce: () => {},
};

const LiveAnnouncerContext = createContext<LiveAnnouncerContextValue>(noopAnnouncer);

/**
 * Persistent root live-region provider (WCAG 2.1 AA SC 4.1.3 / ARIA22).
 *
 * Keeps one polite (`role="status"`) and one assertive (`role="alert"`)
 * `.sr-only` container mounted for the entire lifetime of the app so
 * screen readers never drop announcements from conditionally mounted
 * banners, toasts, or inline status blocks.
 */
export function LiveAnnouncerProvider({ children }: { children: ReactNode }) {
  const [politeMessage, setPoliteMessage] = useState("");
  const [assertiveMessage, setAssertiveMessage] = useState("");
  const politeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const assertiveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (politeTimerRef.current !== null) {
        clearTimeout(politeTimerRef.current);
        politeTimerRef.current = null;
      }
      if (assertiveTimerRef.current !== null) {
        clearTimeout(assertiveTimerRef.current);
        assertiveTimerRef.current = null;
      }
    };
  }, []);

  const announce = useCallback((message: string, politeness: LivePoliteness = "polite") => {
    const trimmed = message.trim();
    if (!trimmed) return;

    const timerRef = politeness === "assertive" ? assertiveTimerRef : politeTimerRef;
    const setMessage = politeness === "assertive" ? setAssertiveMessage : setPoliteMessage;

    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    // Clear first and commit the next message in a separate tick so repeated
    // identical announcements still trigger a DOM mutation and speech.
    setMessage("");
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setMessage(trimmed);
    }, 0);
  }, []);

  const value = useMemo<LiveAnnouncerContextValue>(() => ({ announce }), [announce]);

  return (
    <LiveAnnouncerContext.Provider value={value}>
      {children}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-live-announcer="polite"
        className="sr-only"
      >
        {politeMessage}
      </div>
      <div
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        data-live-announcer="assertive"
        className="sr-only"
      >
        {assertiveMessage}
      </div>
    </LiveAnnouncerContext.Provider>
  );
}

export function useLiveAnnouncer(): LiveAnnouncerContextValue {
  return useContext(LiveAnnouncerContext);
}
