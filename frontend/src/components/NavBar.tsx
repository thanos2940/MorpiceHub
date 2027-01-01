import { memo, useEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";

import { useSwipeBack } from "../hooks/useSwipeBack";
import { ChevronLeft } from "./Icons";

const TITLE_MAX = "max-w-[60%] sm:group-has-[[data-nav-wide]]/nav:max-w-[44%]";

/**
 * The iOS navigation bar.
 *
 * With `large`, the page opens on a big bold title that scrolls away with the
 * content; once it has slid under the bar, the bar takes on its translucent
 * material and the same title fades in at the centre. That hand-off is most
 * of what makes a screen read as an app rather than a web page, and it costs
 * no permanent height: the big title is content, not chrome.
 *
 * The bar is `sticky`, so it works inside any scrolling ancestor — the app's
 * `<main>` or a signed-out page's own scroller — and it pads itself by the
 * status-bar inset, which is what the installed app was missing.
 *
 * The title stays centred while each side fits in its half of what the title
 * leaves. A trailing group too wide for that marks itself `data-nav-wide`,
 * which gives the title less of the row, and drops what it can on phones and
 * once `data-scrolled` is true (`group/nav`), when the title needs the room.
 *
 * `back` renders the back button *and* gives the page the iOS swipe-from-the-
 * left-edge gesture (installed iOS app only; see useSwipeBack), so the two
 * can never disagree about where "back" goes.
 */
export const NavBar = memo(function NavBar({
  title,
  large = false,
  leading,
  trailing,
  children,
  width = "max-w-3xl",
  scrolled: scrolledOverride,
  back,
  backButtonRef,
}: {
  title: string;
  /** Large collapsing title (for top-level screens). */
  large?: boolean;
  leading?: ReactNode;
  trailing?: ReactNode;
  /** Sits under the large title and scrolls away with it (subtitle, search). */
  children?: ReactNode;
  /** Content column width, so the bar lines up with the page below it. */
  width?: string;
  /** For screens that scroll a pane of their own rather than the page. */
  scrolled?: boolean;
  /** Where back goes. `desktop: false` hides the button where the sidebar
   *  already offers the way out. */
  back?: { label: string; onClick: () => void; desktop?: boolean };
  /** Optional ref forwarded to the rendered BackButton for focus management. */
  backButtonRef?: Ref<HTMLButtonElement>;
}) {
  const barRef = useRef<HTMLElement>(null);
  // The page this bar heads is whatever it sits in; that is what the swipe
  // moves. Read lazily, at gesture time, so no re-render is needed.
  const pageRef = useRef<RefObject<HTMLElement>>({
    get current() {
      return barRef.current?.parentElement ?? null;
    },
  });
  useSwipeBack(pageRef.current, back?.onClick);
  const markerRef = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  // Safe-area insets change on rotation, and the observer's margin is the
  // bar's measured height, so it is rebuilt only when that height changes.
  const [barHeight, setBarHeight] = useState<number | null>(null);

  useEffect(() => {
    if (scrolledOverride !== undefined) return;
    let rafId = 0;

    const measure = () => {
      rafId = 0;
      const next = barRef.current?.offsetHeight ?? 0;
      setBarHeight((prev) => (prev === next ? prev : next));
    };

    const onResize = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(measure);
    };

    measure();
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && barRef.current) {
      resizeObserver = new ResizeObserver(onResize);
      resizeObserver.observe(barRef.current);
    }
    window.addEventListener("orientationchange", onResize);
    window.addEventListener("resize", onResize);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      window.removeEventListener("orientationchange", onResize);
      window.removeEventListener("resize", onResize);
    };
  }, [scrolledOverride]);

  useEffect(() => {
    if (scrolledOverride !== undefined || barHeight === null) return;
    const marker = markerRef.current;
    if (!marker || typeof IntersectionObserver === "undefined") return;
    // Watching the title's own position means no scroll listener: nothing
    // runs per frame while the list is moving.
    const observer = new IntersectionObserver(
      ([entry]) => setScrolled(!entry.isIntersecting),
      { rootMargin: `-${barHeight}px 0px 0px 0px`, threshold: 0 },
    );
    observer.observe(marker);
    return () => observer.disconnect();
  }, [scrolledOverride, barHeight, large]);

  const isScrolled = scrolledOverride ?? scrolled;
  const showInlineTitle = !large || isScrolled;
  const hasLeading = Boolean(back || leading);
  const leadingMinWidth = !hasLeading
    ? "min-w-0"
    : back?.desktop === false && !leading
      ? "min-w-[44px] lg:min-w-0"
      : "min-w-[44px]";

  return (
    <>
      <header
        ref={barRef}
        data-scrolled={isScrolled}
        className="nav-bar group/nav sticky top-0 z-30 shrink-0 pt-nav-safe"
      >
        <div className="pt-2">
          <div
            className={`mx-auto flex h-14 w-full items-center gap-1 px-4 sm:gap-2 sm:px-6 lg:px-8 ${width}`}
          >
            <div
              className={`nav-leading flex ${leadingMinWidth} flex-1 basis-0 items-center justify-start gap-1.5 sm:gap-2`}
            >
              {back &&
                (back.desktop === false ? (
                  <div className="min-w-0 lg:hidden">
                    <BackButton
                      label={back.label}
                      onClick={back.onClick}
                      backButtonRef={backButtonRef}
                    />
                  </div>
                ) : (
                  <BackButton
                    label={back.label}
                    onClick={back.onClick}
                    backButtonRef={backButtonRef}
                  />
                ))}
              {leading}
            </div>
            {large ? (
              <p
                aria-hidden="true"
                // Takes no width until it is shown, so a back button with a long
                // label is not squeezed by a title nobody can see yet.
                className={`min-w-0 shrink truncate text-center text-body font-semibold text-label transition-[opacity,transform] duration-300 ease-smooth ${
                  showInlineTitle
                    ? `${TITLE_MAX} translate-y-0 opacity-100`
                    : "max-w-0 translate-y-1 opacity-0"
                }`}
              >
                {title}
              </p>
            ) : (
              <h1
                className={`min-w-0 shrink truncate text-center text-body font-semibold text-label ${TITLE_MAX}`}
              >
                {title}
              </h1>
            )}
            <div className="flex min-w-max flex-1 basis-0 items-center justify-end gap-1 sm:gap-2">
              {trailing}
            </div>
          </div>
        </div>
      </header>

      {large ? (
        <div className={`mx-auto w-full px-5 pb-5 pt-1 sm:px-6 lg:px-8 ${width}`}>
          <div ref={markerRef}>
            <h1 className="text-large font-bold text-label [overflow-wrap:anywhere]">{title}</h1>
          </div>
          {children}
        </div>
      ) : (
        // Zero-height marker: the bar gains its material as soon as anything
        // scrolls beneath it.
        <div ref={markerRef} aria-hidden="true" className="h-px -mb-px" />
      )}
    </>
  );
});

/** Glass capsule back button: chevron plus a short label naming where it goes. */
export function BackButton({
  label,
  onClick,
  backButtonRef,
}: {
  label: string;
  onClick: () => void;
  backButtonRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={backButtonRef}
      type="button"
      onClick={onClick}
      className="back-btn bar-btn min-w-0 max-w-full pl-2.5 pr-4"
      aria-label={label}
    >
      <ChevronLeft className="h-[22px] w-[22px] shrink-0 [stroke-width:2.2]" />
      <span className="back-label truncate text-body font-medium">{label}</span>
    </button>
  );
}

/** Round glass icon button for the bar. Always carries an accessible name. */
export function BarButton({
  label,
  onClick,
  children,
  active = false,
  busy = false,
  className = "",
  badge,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  active?: boolean;
  busy?: boolean;
  className?: string;
  badge?: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      aria-pressed={active || undefined}
      aria-busy={busy || undefined}
      className={`bar-btn bar-btn-icon ${active ? "!bg-accent/[0.16] text-accent-text" : ""} ${className}`}
    >
      {children}
      {badge}
    </button>
  );
}
