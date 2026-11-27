import { useEffect, useRef } from "react";

const EVENT = "morpice:tab-reselect";

/** Announce that the tab for `path` was tapped while already showing. */
export function announceTabReselect(path: string): void {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: path }));
}

/**
 * Run `handler` when the user taps the tab they are already on — iOS's
 * "take me back to the start of this section". The shell already scrolls the
 * page to the top; screens with inner steps (a wizard, a chosen item) use this
 * to return to their first step as well.
 */
export function useTabReselect(path: string, handler: () => void): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    const onReselect = (event: Event) => {
      if ((event as CustomEvent<string>).detail === path) handlerRef.current();
    };
    window.addEventListener(EVENT, onReselect);
    return () => window.removeEventListener(EVENT, onReselect);
  }, [path]);
}
