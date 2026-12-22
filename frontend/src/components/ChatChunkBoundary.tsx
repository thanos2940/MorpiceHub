import { Component, Fragment, type ErrorInfo, type ReactNode } from "react";

import i18n from "i18next";

import { subscribeApiTransport } from "../api";
import { InlineErrorBanner } from "./InlineErrorBanner";

export type ChatChunkFallbackMode = "banner" | "plain-text" | "silent";

export interface ChatChunkBoundaryProps {
  /** Fallback presentation when a lazy chat chunk fails to load or render. */
  mode: ChatChunkFallbackMode;
  /**
   * Child tree or render function. Passing a render function ensures retries
   * evaluate fresh lazy component references after `onRetryChunk` resets them.
   */
  children: ReactNode | (() => ReactNode);
  /** Resets the cached React.lazy factory before retrying. */
  onRetryChunk?: () => void;
  /** Optional key whose change clears error state (and resets the chunk if errored). */
  resetKey?: string | number;
  /** Localized error copy rendered by `InlineErrorBanner` when `mode === "banner"`. */
  errorMessage?: string;
  /** Localized retry button label for `"banner"` and `"plain-text"` modes. */
  retryLabel?: string;
  /** Plain-text content rendered when `mode === "plain-text"` (e.g. Markdown fallback). */
  plainText?: string;
  /**
   * Controls whether the `"banner"` fallback is visible (defaults to `true`).
   * Useful for closed overlays such as `ChatHistorySheet` so an error banner
   * only appears while the overlay is open.
   */
  showFallback?: boolean;
  /** Optional class name applied to the fallback container or banner. */
  className?: string;
}

interface ChatChunkBoundaryState {
  hasError: boolean;
  retryKey: number;
}

function getDefaultRetryLabel(): string {
  const fallback = i18n.language === "el" ? "Δοκίμασε ξανά" : "Try again";
  return i18n.isInitialized ? i18n.t("common.retry", { defaultValue: fallback }) : fallback;
}

/**
 * Local error boundary for lazy-loaded chat chunks. Isolates dynamic import
 * and render failures so `ChatPage` remains mounted with active conversation
 * state, streaming progress, and composer draft intact. Automatically retries
 * on transport `reconnect` events and explicit user retry clicks.
 */
export class ChatChunkBoundary extends Component<
  ChatChunkBoundaryProps,
  ChatChunkBoundaryState
> {
  state: ChatChunkBoundaryState = { hasError: false, retryKey: 0 };
  private unsubscribeTransport: (() => void) | null = null;

  static getDerivedStateFromError(): Partial<ChatChunkBoundaryState> {
    return { hasError: true };
  }

  componentDidMount() {
    this.unsubscribeTransport = subscribeApiTransport((event) => {
      if (event.type === "reconnect" && this.state.hasError) {
        this.handleRetry();
      }
    });
  }

  componentWillUnmount() {
    this.unsubscribeTransport?.();
    this.unsubscribeTransport = null;
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Chat chunk error caught by ChatChunkBoundary:", error, info);
  }

  componentDidUpdate(prevProps: ChatChunkBoundaryProps) {
    if (
      this.state.hasError &&
      this.props.resetKey !== undefined &&
      prevProps.resetKey !== this.props.resetKey
    ) {
      this.handleRetry();
    }
  }

  private handleRetry = () => {
    this.props.onRetryChunk?.();
    this.setState((s) => ({ hasError: false, retryKey: s.retryKey + 1 }));
  };

  render() {
    if (this.state.hasError) {
      if (this.props.mode === "silent") {
        return null;
      }

      if (this.props.mode === "plain-text") {
        return (
          <div className={this.props.className ? `space-y-2 ${this.props.className}` : "space-y-2"}>
            <div className="prose-hub prose-chat whitespace-pre-wrap">
              {this.props.plainText ?? ""}
            </div>
            <div>
              <button
                type="button"
                onClick={this.handleRetry}
                className="btn btn-sm btn-gray"
              >
                {this.props.retryLabel ?? getDefaultRetryLabel()}
              </button>
            </div>
          </div>
        );
      }

      if (this.props.showFallback === false) {
        return null;
      }

      const fallbackMessage =
        this.props.errorMessage ??
        (i18n.isInitialized
          ? i18n.t("chat.errors.assistant_error", {
              defaultValue:
                i18n.language === "el"
                  ? "Κάτι πήγε στραβά. Δοκίμασε ξανά."
                  : "Something went wrong. Please try again.",
            })
          : i18n.language === "el"
            ? "Κάτι πήγε στραβά. Δοκίμασε ξανά."
            : "Something went wrong. Please try again.");

      return (
        <InlineErrorBanner
          message={fallbackMessage}
          onRetry={this.handleRetry}
          retryLabel={this.props.retryLabel}
          className={this.props.className}
        />
      );
    }

    const content =
      typeof this.props.children === "function"
        ? this.props.children()
        : this.props.children;

    return <Fragment key={this.state.retryKey}>{content}</Fragment>;
  }
}
