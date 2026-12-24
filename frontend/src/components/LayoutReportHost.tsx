import { Suspense } from "react";

import { retryableLazy as lazy } from "../utils/retryableLazy";
import {
  ChunkErrorBoundary,
  ChunkOverlayLoading,
} from "./ChunkErrorBoundary";
import type { OpenReportIssueOptions } from "./Layout";
import type { ReportIssueResult } from "./ReportIssueSheet";

const ReportIssueSheet = lazy(() => import("./ReportIssueSheet"));

export interface LayoutReportHostProps {
  reportOpen: boolean;
  reportRequestKey: number;
  reportOptions: OpenReportIssueOptions;
  username: string;
  ownerName: string;
  closeReportIssue: () => void;
  handleReportSubmitted: (result: ReportIssueResult) => void;
}

export default function LayoutReportHost({
  reportOpen,
  reportRequestKey,
  reportOptions,
  username,
  ownerName,
  closeReportIssue,
  handleReportSubmitted,
}: LayoutReportHostProps) {
  return (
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
  );
}
