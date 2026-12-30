import { Component, createRef, type ErrorInfo, type ReactNode } from "react";

import i18n from "i18next";

import { api, subscribeApiTransport } from "../api";
import { AlertIcon } from "./Icons";

interface Props {
  children: ReactNode;
  /** Changing this clears the error — used to recover on navigation. */
  resetKey?: string;
  /** Invoked before retrying on Try again, reconnect, navigation, or unmount while errored. */
  onRetry?: () => void;
}

interface State {
  error: Error | null;
  ownerName: string;
}

const COPY = {
  el: {
    title: "Κάτι χάλασε σε αυτή τη σελίδα",
    blurb: (owner: string) =>
      `Δεν φταις εσύ. Δοκίμασε ξανά — αν συνεχίσει, στείλε μήνυμα στον ${owner}.`,
    retry: "Δοκίμασε ξανά",
    reload: "Άνοιξε την εφαρμογή από την αρχή",
  },
  en: {
    title: "Something broke on this page",
    blurb: (owner: string) =>
      `It's not you. Try again — if it keeps happening, message ${owner}.`,
    retry: "Try again",
    reload: "Restart the app",
  },
};

/**
 * Without this, a render error anywhere blanks the whole app: React unmounts
 * the tree and the user is left staring at the background colour with no way
 * back. The message deliberately avoids naming the failure — the people using
 * this hub can't act on a stack trace, and it goes to the console anyway.
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, ownerName: "Thanos" };
  private mounted = false;
  private unsubscribeTransport: (() => void) | null = null;
  private headingRef = createRef<HTMLHeadingElement>();

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  private focusFallback() {
    this.headingRef.current?.focus?.({ preventScroll: true });
  }

  componentDidMount() {
    this.mounted = true;
    if (this.state.error) {
      this.focusFallback();
    }
    this.unsubscribeTransport = subscribeApiTransport((event) => {
      if (event.type === "reconnect" && this.state.error) {
        this.handleRetry();
      }
    });
    void api
      .config()
      .then((cfg) => {
        if (this.mounted && cfg.owner_name) {
          this.setState({ ownerName: cfg.owner_name });
        }
      })
      .catch(() => {
        /* fallback owner name remains "Thanos" */
      });
  }

  componentWillUnmount() {
    this.mounted = false;
    this.unsubscribeTransport?.();
    this.unsubscribeTransport = null;
    if (this.state.error) {
      this.props.onRetry?.();
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Render error caught by ErrorBoundary:", error, info);
  }

  componentDidUpdate(prev: Props, prevState: State) {
    if (!prevState.error && this.state.error) {
      this.focusFallback();
    }
    // Navigating away from a broken page should give the user a working app
    // again rather than a sticky error screen.
    if (prevState.error && this.state.error && prev.resetKey !== this.props.resetKey) {
      prev.onRetry?.();
      this.setState({ error: null });
    }
  }

  private handleRetry = () => {
    this.props.onRetry?.();
    this.setState({ error: null });
  };

  render() {
    if (!this.state.error) return this.props.children;

    const lang = i18n.language === "el" ? "el" : "en";
    const copy = COPY[lang];
    const owner = this.state.ownerName || "Thanos";
    const title = i18n.isInitialized
      ? i18n.t("errorBoundary.title", { defaultValue: copy.title })
      : copy.title;
    const blurb = i18n.isInitialized
      ? i18n.t("errorBoundary.blurb", { owner, defaultValue: copy.blurb(owner) })
      : copy.blurb(owner);
    const retry = i18n.isInitialized
      ? i18n.t("errorBoundary.retry", { defaultValue: copy.retry })
      : copy.retry;
    const reload = i18n.isInitialized
      ? i18n.t("errorBoundary.reload", { defaultValue: copy.reload })
      : copy.reload;

    return (
      <div className="flex min-h-full flex-1 items-center justify-center overflow-y-auto px-6 pt-[calc(var(--safe-top)+24px)] pb-[calc(max(var(--tabbar-space),var(--safe-bottom))_+_24px)]">
        <div className="flex w-full max-w-sm flex-col items-center text-center">
          <div role="alert" className="flex flex-col items-center">
            <span className="flex h-16 w-16 items-center justify-center rounded-full bg-warning/[0.12] text-warning">
              <AlertIcon className="h-8 w-8" />
            </span>

            <h2
              ref={this.headingRef}
              tabIndex={-1}
              className="mt-5 text-title3 font-semibold text-label outline-none"
            >
              {title}
            </h2>
            <p className="mt-2 text-body text-label-2">{blurb}</p>
          </div>

          <div className="mt-8 flex w-full flex-col gap-2.5">
            <button
              type="button"
              onClick={this.handleRetry}
              className="btn btn-lg btn-filled w-full"
            >
              {retry}
            </button>
            <button
              type="button"
              onClick={() => {
                window.location.reload();
              }}
              className="btn btn-lg btn-gray w-full"
            >
              {reload}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
