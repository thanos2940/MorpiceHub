export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function getScrollBehavior(preferred: ScrollBehavior = "smooth"): ScrollBehavior {
  return preferred === "smooth" && prefersReducedMotion() ? "auto" : preferred;
}

export function scrollElementTo(
  el: Pick<Element, "scrollTo"> | null | undefined,
  options: ScrollToOptions,
): void {
  if (!el || typeof el.scrollTo !== "function") return;
  el.scrollTo({
    ...options,
    behavior: getScrollBehavior(options.behavior ?? "smooth"),
  });
}

export function scrollElementIntoView(
  el: Pick<Element, "scrollIntoView"> | null | undefined,
  options: ScrollIntoViewOptions = {},
): void {
  if (!el || typeof el.scrollIntoView !== "function") return;
  el.scrollIntoView({
    ...options,
    behavior: getScrollBehavior(options.behavior ?? "smooth"),
  });
}
