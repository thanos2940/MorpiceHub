import { Suspense } from "react";

import { retryableLazy as lazy } from "../utils/retryableLazy";
import {
  ChunkErrorBoundary,
  ChunkOverlayLoading,
  SilentToastAnnouncer,
} from "./ChunkErrorBoundary";
import type { OpenReportIssueOptions } from "./Layout";
import type { ReportIssueResult } from "./ReportIssueSheet";
import type { ToastData } from "./Toast";

const ReportIssueSheet = lazy(() => import("./ReportIssueSheet"));
const LazyToast = lazy(() =>
  import("./Toast").then((m) => ({ default: m.Toast })),
);

export interface LayoutReportHostProps {
  hasOpenedReport: boolean;
  reportOpen: boolean;
  reportRequestKey: number;
  reportOptions: OpenReportIssueOptions;
  username: string;
  ownerName: string;
  closeReportIssue: () => void;
  handleReportSubmitted: (result: ReportIssueResult) => void;
  hasShownReportToast: boolean;
  reportToast: ToastData | null;
  onCloseReportToast: () => void;
}

export default function LayoutReportHost({
  hasOpenedReport,
  reportOpen,
  reportRequestKey,
  reportOptions,
  username,
  ownerName,
  closeReportIssue,
  handleReportSubmitted,
  hasShownReportToast,
  reportToast,
  onCloseReportToast,
}: LayoutReportHostProps) {
  return (
    <>
      {hasOpenedReport && (
        <ChunkErrorBoundary
          variant="overlay"
          active={reportOpen}
          resetKey={`${reportOpen}-${reportRequestKey}`}
          onRetry={ReportIssueSheet.reset}
          onDismiss={closeReportIssue}
        >
          <Suspense fallback={reportOpen ? <ChunkOverlayLoading /> : null}>
            <ReportIssueSheet
              open={reportOpen}
              onClose={closeReportIssue}
              onSubmitted={handleReportSubmitted}
              username={username}
              ownerName={ownerName}
              conversationId={reportOptions.conversationId ?? null}
              initialSummary={reportOptions.initialSummary ?? ""}
              fallbackSession={reportOptions.fallbackSession ?? null}
              context={reportOptions.context ?? null}
              description={reportOptions.description}
              placeholder={reportOptions.placeholder}
              onSubmit={reportOptions.onSubmit}
              requestKey={reportRequestKey}
            />
          </Suspense>
        </ChunkErrorBoundary>
      )}

      {hasShownReportToast && (
        <ChunkErrorBoundary
          variant="silent"
          resetKey={reportToast?.id ?? "none"}
          onRetry={LazyToast.reset}
          fallback={<SilentToastAnnouncer toast={reportToast} />}
        >
          <Suspense fallback={null}>
            <LazyToast toast={reportToast} onClose={onCloseReportToast} />
          </Suspense>
        </ChunkErrorBoundary>
      )}
    </>
  );
}
