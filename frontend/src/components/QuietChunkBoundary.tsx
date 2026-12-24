import { Component, type ReactNode } from "react";

import { subscribeApiTransport } from "../api";

interface Props {
  children: ReactNode;
  /** Changing this clears the error and tries again. */
  resetKey?: string | number | boolean;
  /** Clears the failed chunk before the next try. */
  onRetry?: () => void;
  /** Called once per failure, so the shell can say something useful. */
  onError?: () => void;
  /** Rendered in place of the failed chunk. Defaults to nothing. */
  fallback?: ReactNode;
}

/**
 * Keeps a failed shell overlay (toast, report sheet) from replacing the page.
 *
 * `ChunkErrorBoundary` draws the retry card for overlays inside a page, but it
 * ships in the lazy-shared chunk. This one is small enough for the entry
 * bundle, where the overlay hosts themselves are loaded from.
 */
export class QuietChunkBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };
  private unsubscribe: (() => void) | null = null;

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidMount() {
    this.unsubscribe = subscribeApiTransport((event) => {
      if (event.type === "reconnect" && this.state.failed) this.retry();
    });
  }

  componentWillUnmount() {
    this.unsubscribe?.();
    if (this.state.failed) this.props.onRetry?.();
  }

  componentDidCatch(error: Error) {
    console.error("Shell overlay failed to load:", error);
    this.props.onError?.();
  }

  componentDidUpdate(prev: Props, prevState: { failed: boolean }) {
    if (prevState.failed && this.state.failed && prev.resetKey !== this.props.resetKey) {
      this.retry();
    }
  }

  private retry() {
    this.props.onRetry?.();
    this.setState({ failed: false });
  }

  render() {
    return this.state.failed ? (this.props.fallback ?? null) : this.props.children;
  }
}
