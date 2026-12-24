import { retryableLazy as lazy } from "../utils/retryableLazy";
import { LazyToastSlot } from "./ChunkErrorBoundary";
import type { ToastData } from "./Toast";

const LazyToast = lazy(() =>
  import("./Toast").then((m) => ({ default: m.Toast })),
);

export interface ToastHostProps {
  toast: ToastData | null;
  showDiagnostics: boolean;
  onClose: () => void;
  onPauseChange: (paused: boolean, toastId: string | null) => void;
}

/** The app's single toast, split from `ToastProvider` so the entry bundle stays light. */
export default function ToastHost({
  toast,
  showDiagnostics,
  onClose,
  onPauseChange,
}: ToastHostProps) {
  return (
    <LazyToastSlot chunk={LazyToast} toast={toast}>
      <LazyToast
        toast={toast}
        showDiagnostics={showDiagnostics}
        onClose={onClose}
        onPauseChange={onPauseChange}
      />
    </LazyToastSlot>
  );
}
