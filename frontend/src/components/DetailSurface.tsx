import {
  Suspense,
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";

import { retryableLazy as lazy } from "../utils/retryableLazy";
import { XIcon } from "./Icons";
import { QuietChunkBoundary } from "./QuietChunkBoundary";

// Layout hosts the pane's slot, so this module is in the entry bundle. The
// sheet is only needed once something opens on a narrow screen.
const LazySheet = lazy(() => import("./Sheet").then((m) => ({ default: m.Sheet })));

/** Tailwind's `xl`: from here there is room for a list and its detail. */
export const DETAIL_SURFACE_QUERY = "(min-width: 1280px)";

function subscribeDesktop(onChange: () => void): () => void {
  if (typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(DETAIL_SURFACE_QUERY);
  if (typeof query.addEventListener === "function") {
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }
  query.addListener(onChange);
  return () => query.removeListener(onChange);
}

const isDesktop = () =>
  typeof window.matchMedia === "function" && window.matchMedia(DETAIL_SURFACE_QUERY).matches;

/** Whether details open in the side pane rather than a sheet. */
export function useDetailSurfaceDesktop(): boolean {
  return useSyncExternalStore(subscribeDesktop, isDesktop, () => false);
}

/**
 * The element `Layout` offers beside the page for the pane. Null while the
 * shell is still mounting, undefined outside it (the pane then renders where
 * it is used).
 */
const DetailSlotContext = createContext<HTMLElement | null | undefined>(undefined);
export const DetailSlotProvider = DetailSlotContext.Provider;

export interface DetailSurfaceProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  /** Pinned under the scrolling body: primary actions go here. */
  footer?: ReactNode;
  /** Overrides the close button's accessible name. */
  closeLabel?: string;
}

/**
 * Details of the selected item: a bottom sheet below 1280px, and from there a
 * 360px pane on the right that leaves the list beside it usable.
 *
 * Only one can be open at a time. A page that stays mounted while hidden, as
 * Chat does, must pass `open={false}` when it is not on screen, because the
 * pane is drawn in the shell rather than inside the page.
 */
export function DetailSurface(props: DetailSurfaceProps) {
  const desktop = useDetailSurfaceDesktop();
  const slot = useContext(DetailSlotContext);
  const { open, onClose, title, children, footer, closeLabel } = props;

  // The sheet stays mounted while closed so it can play its exit, but its code
  // is not fetched until the first time it opens.
  const sheetUsed = useRef(false);
  if (desktop) sheetUsed.current = false;
  else if (open) sheetUsed.current = true;

  if (desktop) {
    if (!open || slot === null) return null;
    const pane = <DetailPane {...props} />;
    return slot ? createPortal(pane, slot) : pane;
  }

  if (!sheetUsed.current) return null;
  return (
    <QuietChunkBoundary resetKey={open} onRetry={LazySheet.reset} onError={onClose}>
      <Suspense fallback={null}>
        <LazySheet
          open={open}
          onClose={onClose}
          title={title}
          footer={footer}
          closeLabel={closeLabel}
        >
          {children}
        </LazySheet>
      </Suspense>
    </QuietChunkBoundary>
  );
}

/** The non-modal desktop half of `DetailSurface`. */
export function DetailPane({
  onClose,
  title,
  children,
  footer,
  closeLabel,
}: Omit<DetailSurfaceProps, "open">) {
  const { t } = useTranslation();
  const titleId = useId();
  const paneRef = useRef<HTMLElement>(null);

  // Focus stays in the list on open. If it is inside the pane when the pane
  // goes, hand it back to whatever opened it instead of dropping it on <body>.
  useEffect(() => {
    const pane = paneRef.current;
    let opener = document.activeElement as HTMLElement | null;
    let focusInside = false;
    const onFocusIn = (event: FocusEvent) => {
      const from = event.relatedTarget as HTMLElement | null;
      if (from && !pane?.contains(from)) opener = from;
      focusInside = true;
    };
    const onFocusOut = (event: FocusEvent) => {
      // Removal blurs with no next target; only a real move out counts.
      if (event.relatedTarget) focusInside = false;
    };
    pane?.addEventListener("focusin", onFocusIn);
    pane?.addEventListener("focusout", onFocusOut);
    return () => {
      pane?.removeEventListener("focusin", onFocusIn);
      pane?.removeEventListener("focusout", onFocusOut);
      const active = document.activeElement;
      const lost = !active || active === document.body;
      if (focusInside && lost && opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    onClose();
  };

  return (
    <aside
      ref={paneRef}
      aria-labelledby={titleId}
      data-detail-pane=""
      onKeyDown={onKeyDown}
      className="flex h-full w-[360px] shrink-0 flex-col overflow-hidden border-l border-sep bg-surface-solid animate-push-in motion-reduce:animate-none"
    >
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <header className="sticky top-0 z-10 flex items-center gap-3 border-b border-sep bg-surface-solid px-5 pb-3 pt-[calc(var(--safe-top)+16px)]">
          <h2
            id={titleId}
            className="min-w-0 flex-1 text-title3 font-bold text-label [overflow-wrap:anywhere]"
          >
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={closeLabel ?? t("common.close")}
            className="bar-btn bar-btn-icon"
          >
            <XIcon className="h-4 w-4 [stroke-width:2.4]" />
          </button>
        </header>
        <div className="px-5 py-4">{children}</div>
      </div>
      {footer && (
        <div className="shrink-0 border-t border-sep px-5 pb-[max(16px,var(--safe-bottom))] pt-3">
          {footer}
        </div>
      )}
    </aside>
  );
}
