import {
  createElement,
  forwardRef,
  type ComponentPropsWithRef,
  type ComponentType,
} from "react";

export type RetryableLazyComponent<T extends ComponentType<any>> = ComponentType<
  ComponentPropsWithRef<T>
> & {
  /** Clears a rejected load state so the next render retries the dynamic import. */
  reset: () => void;
  /** Speculatively triggers the dynamic import so the component resolves before render. */
  preload: () => Promise<void>;
};

type LazyLoadState<T extends ComponentType<any>> =
  | { status: "idle" }
  | { status: "pending"; promise: Promise<void> }
  | { status: "resolved"; component: T }
  | { status: "rejected"; error: unknown };

/**
 * Retryable lazy component factory: wraps a dynamic import loader so a rejected
 * chunk load can be cleared via `.reset()` and retried without reloading the
 * entire app, while keeping a stable resolved component identity for mounted
 * sibling instances.
 */
export function retryableLazy<T extends ComponentType<any>>(
  loader: () => Promise<{ default: T }>,
): RetryableLazyComponent<T> {
  let state: LazyLoadState<T> = { status: "idle" };

  function startLoad(): Promise<void> {
    let rawPromise: Promise<{ default: T }>;
    try {
      rawPromise = loader();
    } catch (error: unknown) {
      state = { status: "rejected", error };
      throw error;
    }

    let promise: Promise<void>;
    promise = rawPromise.then(
      (mod) => {
        if (state.status === "pending" && state.promise === promise) {
          if (mod && mod.default) {
            state = { status: "resolved", component: mod.default };
          } else {
            state = {
              status: "rejected",
              error: new Error("Lazy module did not export a default component"),
            };
          }
        }
      },
      (error: unknown) => {
        if (state.status === "pending" && state.promise === promise) {
          state = { status: "rejected", error };
        }
      },
    );
    state = { status: "pending", promise };
    return promise;
  }

  const Retryable = forwardRef<unknown, Record<string, unknown>>((props, ref) => {
    if (state.status === "idle") {
      throw startLoad();
    }
    if (state.status === "pending") {
      throw state.promise;
    }
    if (state.status === "rejected") {
      throw state.error;
    }
    return createElement(
      state.component as unknown as ComponentType<Record<string, unknown>>,
      ref ? { ...props, ref } : props,
    );
  });
  Retryable.displayName = "RetryableLazy";

  const component = Retryable as unknown as RetryableLazyComponent<T>;
  component.reset = () => {
    if (state.status === "rejected") {
      state = { status: "idle" };
    }
  };
  component.preload = () => {
    if (state.status === "resolved") return Promise.resolve();
    if (state.status === "pending") return state.promise;
    if (state.status === "rejected") return Promise.resolve();
    try {
      return startLoad();
    } catch {
      return Promise.resolve();
    }
  };
  return component;
}
