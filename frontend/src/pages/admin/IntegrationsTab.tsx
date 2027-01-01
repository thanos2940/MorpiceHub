import { memo, useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";

import {
  api,
  isAbortError,
  type CircuitBreakerStatus,
  type IntegrationDiagnostic,
} from "../../api";
import { CheckIcon, RefreshIcon, Spinner, XIcon } from "../../components/Icons";
import { Switch } from "../../components/Switch";
import type { ToastData } from "../../components/Toast";
import type { OfflineActionGuard } from "../../hooks/useOfflineActionGuard";
import { usePerKeyBusy } from "./adminFormatters";
import { useTransitionFocus } from "../../hooks/useTransitionFocus";
import { useVisibilityCountdown } from "../../hooks/useVisibilityCountdown";
import { resolveAdminError, resolveProbeError } from "../../utils/adminLocalization";
import { formatIntegrationName } from "../../utils/maintenanceDegraded";
import { formatDateTime } from "./adminFormatters";
import { guardedActionProps } from "./adminFormatters";

/** Busy key for the whole-tab refresh; every other key is a service row. */
const FORCE_REFRESH_KEY = "force-refresh";

export interface IntegrationActionCoordinator {
  /**
   * Abort any competing in-flight integration poll or force refresh, advance the
   * shared generation counter, and mark an operator action or force refresh in flight.
   */
  beginAction: (options?: { abortController?: AbortController }) => number;
  /**
   * Abort any competing in-flight integration poll (and optionally force refresh)
   * and advance the shared generation counter.
   */
  advanceGeneration: (options?: { abortForceRefresh?: boolean }) => number;
  /** Mark an operator action or force refresh settled so background polling can resume. */
  endAction: (abortController?: AbortController) => void;
  /** Return whether `generation` is still the latest shared integration generation. */
  isCurrentGeneration: (generation: number) => boolean;
}

export interface IntegrationsTabProps {
  integrations: Record<string, IntegrationDiagnostic>;
  lang: "el" | "en";
  offlineGuard?: OfflineActionGuard;
  onSetIntegrations: Dispatch<SetStateAction<Record<string, IntegrationDiagnostic>>>;
  onMarkLoaded: () => void;
  onReloadOverview: (force?: boolean) => void;
  /** Clears dependent tab errors and refreshes the overview after a test, maintenance toggle or breaker reset. */
  onIntegrationActionComplete?: (service: string) => void;
  /** Shared generation and abort coordinator owned by Admin.tsx to prevent poll/action races. */
  integrationCoordinator?: IntegrationActionCoordinator;
  onToast: (toast: ToastData | null) => void;
}

export default function IntegrationsTab({
  integrations,
  lang,
  offlineGuard,
  onSetIntegrations,
  onMarkLoaded,
  onReloadOverview,
  onIntegrationActionComplete,
  integrationCoordinator,
  onToast,
}: IntegrationsTabProps) {
  const completeIntegrationAction = (service: string) => {
    if (onIntegrationActionComplete) {
      onIntegrationActionComplete(service);
    } else {
      onReloadOverview();
    }
  };
  const { t } = useTranslation();
  const { isBusy, runWithKey } = usePerKeyBusy();
  const forceRefreshingIntegrations = isBusy(FORCE_REFRESH_KEY);
  // The row key keeps test, reset and maintenance exclusive per service; the
  // action key says which of the three buttons shows progress.
  const runRowAction = (
    service: string,
    action: "test" | "maintenance" | "reset",
    fn: () => Promise<void>,
  ) => runWithKey(service, () => runWithKey(`${action}:${service}`, fn));
  const actionSeqRef = useRef(0);
  const { captureTrigger, scheduleFocus } = useTransitionFocus();
  const forceRefreshAbortRef = useRef<AbortController | null>(null);
  const coordinatorRef = useRef(integrationCoordinator);
  coordinatorRef.current = integrationCoordinator;

  useEffect(() => {
    return () => {
      forceRefreshAbortRef.current?.abort();
      forceRefreshAbortRef.current = null;
      actionSeqRef.current += 1;
      coordinatorRef.current?.advanceGeneration({ abortForceRefresh: true });
    };
  }, []);

  const beginIntegrationAction = (abortController?: AbortController): number => {
    if (forceRefreshAbortRef.current && forceRefreshAbortRef.current !== abortController) {
      forceRefreshAbortRef.current.abort();
    }
    forceRefreshAbortRef.current = abortController ?? null;
    if (coordinatorRef.current) {
      return coordinatorRef.current.beginAction(
        abortController ? { abortController } : undefined,
      );
    }
    return ++actionSeqRef.current;
  };

  const advanceIntegrationGeneration = (abortForceRefresh = true): number => {
    if (abortForceRefresh) {
      forceRefreshAbortRef.current?.abort();
      forceRefreshAbortRef.current = null;
    }
    if (coordinatorRef.current) {
      return coordinatorRef.current.advanceGeneration({ abortForceRefresh });
    }
    return ++actionSeqRef.current;
  };

  const endIntegrationAction = (abortController?: AbortController) => {
    if (abortController && forceRefreshAbortRef.current === abortController) {
      forceRefreshAbortRef.current = null;
    }
    coordinatorRef.current?.endAction(abortController);
  };

  const isCurrentIntegrationGeneration = (generation: number): boolean => {
    if (coordinatorRef.current) {
      return coordinatorRef.current.isCurrentGeneration(generation);
    }
    return generation === actionSeqRef.current;
  };

  const handleForceRefreshIntegrations = async () => {
    await runWithKey(FORCE_REFRESH_KEY, async () => {
      const controller = new AbortController();
      const refreshGen = beginIntegrationAction(controller);
      try {
        const fresh = await api.integrations(true, { signal: controller.signal });
        if (controller.signal.aborted || !isCurrentIntegrationGeneration(refreshGen)) return;
        advanceIntegrationGeneration(false);
        onSetIntegrations(fresh);
        onMarkLoaded();
      } catch (err) {
        if (
          isAbortError(err) ||
          controller.signal.aborted ||
          !isCurrentIntegrationGeneration(refreshGen)
        ) {
          return;
        }
        const resolved = resolveAdminError(err, t, t("admin.loadError"));
        onToast({
          id: `int-refresh-err-${Date.now()}`,
          type: "error",
          title: t("common.error"),
          message: resolved.message,
          diagnostic: resolved.diagnostic,
        });
      } finally {
        endIntegrationAction(controller);
      }
    });
  };

  const handleTestIntegration = async (service: string) => {
    if (forceRefreshingIntegrations) return;
    await runRowAction(service, "test", async () => {
      beginIntegrationAction();
      try {
        const res = await api.testIntegration(service);
        const updated: IntegrationDiagnostic = {
          configured: res.configured,
          reachable: res.reachable,
          maintenance: res.maintenance,
          latency_ms: res.latency_ms,
          status_code: res.status_code,
          error: res.error,
          error_code: res.error_code,
          checked_at: res.checked_at,
          circuit_breaker: res.circuit_breaker,
        };
        advanceIntegrationGeneration();
        onSetIntegrations((prev) => ({ ...prev, [service]: updated }));
        const label = formatIntegrationName(service);
        if (res.reachable) {
          onToast({
            id: `int-test-ok-${service}-${Date.now()}`,
            type: "success",
            title: label,
            message:
              res.latency_ms != null
                ? t("admin.integrationDiag.testSuccess", { service: label, ms: res.latency_ms })
                : t("admin.integrationDiag.testSuccessNoLatency", { service: label }),
          });
        } else {
          const probeErr = resolveProbeError(res, t);
          onToast({
            id: `int-test-fail-${service}-${Date.now()}`,
            type: "error",
            title: t("admin.integrationDiag.testFailed", { service: label }),
            message: probeErr.message,
            diagnostic: probeErr.diagnostic,
          });
        }
        completeIntegrationAction(service);
      } catch (err) {
        const resolved = resolveAdminError(err, t, t("admin.loadError"));
        onToast({
          id: `int-test-err-${service}-${Date.now()}`,
          type: "error",
          title: t("common.error"),
          message: resolved.message,
          diagnostic: resolved.diagnostic,
        });
      } finally {
        endIntegrationAction();
      }
    });
  };

  const handleToggleMaintenance = async (service: string, next: boolean) => {
    if (forceRefreshingIntegrations) return;
    await runRowAction(service, "maintenance", async () => {
      beginIntegrationAction();
      try {
        const res = await api.setIntegrationMaintenance(service, next);
        advanceIntegrationGeneration();
        onSetIntegrations((prev) => ({ ...prev, [service]: res.status }));
        const label = formatIntegrationName(service);
        onToast({
          id: `int-maint-${service}-${Date.now()}`,
          type: next ? "info" : "success",
          title: label,
          message: next
            ? t("admin.integrationDiag.maintenanceEnabled", { service: label })
            : t("admin.integrationDiag.maintenanceDisabled", { service: label }),
        });
        completeIntegrationAction(service);
      } catch (err) {
        const label = formatIntegrationName(service);
        const resolved = resolveAdminError(err, t, t("admin.loadError"));
        onToast({
          id: `int-maint-err-${service}-${Date.now()}`,
          type: "error",
          title: t("admin.integrationDiag.maintenanceError", { service: label }),
          message: resolved.message,
          diagnostic: resolved.diagnostic,
        });
      } finally {
        endIntegrationAction();
      }
    });
  };

  const handleResetBreaker = async (service: string, button: HTMLElement) => {
    if (forceRefreshingIntegrations) return;
    // Reset disappears once the breaker closes; "Test now" and the row stay.
    const fallbacks = [button.nextElementSibling as HTMLElement | null, button.closest("li")];
    await runRowAction(service, "reset", async () => {
      beginIntegrationAction();
      try {
        const res = await api.resetIntegrationBreaker(service);
        advanceIntegrationGeneration();
        onSetIntegrations((prev) => ({ ...prev, [service]: res.status }));
        const label = formatIntegrationName(service);
        if (res.status.reachable) {
          onToast({
            id: `int-reset-ok-${service}-${Date.now()}`,
            type: "success",
            title: label,
            message: t("admin.integrationDiag.breakerResetSuccess", { service: label }),
          });
        } else if (res.status.maintenance || !res.status.configured) {
          onToast({
            id: `int-reset-closed-${service}-${Date.now()}`,
            type: "info",
            title: label,
            message: t("admin.integrationDiag.breakerResetClosed", { service: label }),
          });
        } else {
          const probeErr = resolveProbeError(res.status, t);
          onToast({
            id: `int-reset-fail-${service}-${Date.now()}`,
            type: "error",
            title: t("admin.integrationDiag.breakerResetUnreachable", { service: label }),
            message: probeErr.message,
            diagnostic: probeErr.diagnostic,
          });
        }
        completeIntegrationAction(service);
      } catch (err) {
        const label = formatIntegrationName(service);
        const resolved = resolveAdminError(err, t, t("admin.loadError"));
        onToast({
          id: `int-reset-err-${service}-${Date.now()}`,
          type: "error",
          title: t("admin.integrationDiag.breakerResetError", { service: label }),
          message: resolved.message,
          diagnostic: resolved.diagnostic,
        });
      } finally {
        endIntegrationAction();
      }
    });
    captureTrigger(button);
    scheduleFocus([button, ...fallbacks]);
  };

  const entries = Object.entries(integrations);
  const configuredEntries = entries.filter(([, s]) => s.configured);
  const pausedCount = configuredEntries.filter(([, s]) => Boolean(s.maintenance)).length;
  const activeConfiguredCount = configuredEntries.length - pausedCount;
  const onlineCount = configuredEntries.filter(
    ([, s]) => !s.maintenance && s.reachable,
  ).length;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <p className="text-footnote text-label-2 tabular-nums">
          {pausedCount > 0
            ? t("admin.integrationDiag.summaryOnlineWithPaused", {
                online: onlineCount,
                configured: activeConfiguredCount,
                paused: pausedCount,
              })
            : t("admin.integrationDiag.summaryOnline", {
                online: onlineCount,
                configured: activeConfiguredCount,
              })}
        </p>
        <button
          type="button"
          {...guardedActionProps(offlineGuard, forceRefreshingIntegrations)}
          onClick={() => void handleForceRefreshIntegrations()}
          className="btn btn-sm btn-gray inline-flex items-center gap-2"
        >
          <RefreshIcon
            className={`h-4 w-4 ${forceRefreshingIntegrations ? "animate-spin text-accent-text" : ""}`}
          />
          <span>
            {forceRefreshingIntegrations
              ? t("admin.integrationDiag.refreshingAll")
              : t("admin.integrationDiag.forceRefresh")}
          </span>
        </button>
      </div>

      <ul className="group-list">
        {entries.map(([name, state]) => {
          const displayName = formatIntegrationName(name);
          const inMaintenance = state.configured && Boolean(state.maintenance);
          const breaker = state.circuit_breaker;
          const breakerTripped = Boolean(breaker && breaker.state !== "closed");
          const isTesting = isBusy(`test:${name}`);
          const isResetting = isBusy(`reset:${name}`);
          const rowLocked = forceRefreshingIntegrations || isBusy(name);
          const dotClass = !state.configured
            ? "bg-label-3"
            : inMaintenance
              ? "bg-warning"
              : state.reachable
                ? "bg-positive"
                : "bg-danger";

          return (
            <li
              key={name}
              tabIndex={-1}
              className={
                state.configured
                  ? "flex flex-col gap-3 px-4 py-3.5"
                  : "flex flex-col gap-1.5 px-4 py-3.5"
              }
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${dotClass}`} />
                  <p className="truncate text-body font-medium text-label">
                    {displayName}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={`tag ${state.configured ? "tag-gray" : "tag-amber"}`}>
                    {state.configured ? t("admin.configured") : t("admin.notConfigured")}
                  </span>

                  {inMaintenance ? (
                    <span className="tag tag-amber">
                      {t("admin.integrationDiag.maintenanceActive")}
                    </span>
                  ) : state.configured ? (
                    <span className={`tag ${state.reachable ? "tag-green" : "tag-red"}`}>
                      {state.reachable ? (
                        <CheckIcon className="h-3.5 w-3.5 [stroke-width:2.6]" />
                      ) : (
                        <XIcon className="h-3.5 w-3.5 [stroke-width:2.6]" />
                      )}
                      {state.reachable ? t("admin.reachable") : t("admin.unreachable")}
                    </span>
                  ) : null}

                  {state.latency_ms != null &&
                    state.configured &&
                    !inMaintenance &&
                    state.error_code !== "circuit_breaker_open" && (
                    <span className="tag tag-gray tabular-nums">
                      {t("admin.integrationDiag.latency", { ms: state.latency_ms })}
                    </span>
                  )}

                  {state.status_code != null &&
                    state.configured &&
                    !state.reachable &&
                    !inMaintenance &&
                    state.error_code !== "circuit_breaker_open" && (
                    <span className="tag tag-red tabular-nums">
                      {t("admin.integrationDiag.httpStatus", { code: state.status_code })}
                    </span>
                  )}

                  {state.configured && breaker && breaker.state !== "closed" && (
                    <BreakerBadge breaker={breaker} checkedAt={state.checked_at} />
                  )}
                </div>
              </div>

              {state.configured ? (
                <>
                  {(inMaintenance || state.error_code || state.error) && (() => {
                    const probeErr = resolveProbeError(state, t);
                    return (
                      <div
                        className={`rounded-[10px] border px-3 py-2 text-footnote break-words ${
                          inMaintenance
                            ? "border-warning/25 bg-warning/[0.09] text-warning"
                            : "border-danger/25 bg-danger/[0.09] text-danger-text"
                        }`}
                      >
                        <p>{probeErr.message}</p>
                        {probeErr.diagnostic?.detail && (
                          <p className="mt-1 break-words font-mono text-caption text-label-2">
                            {probeErr.diagnostic.detail}
                          </p>
                        )}
                      </div>
                    );
                  })()}

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <span className="text-caption text-label-3 tabular-nums">
                      {t("admin.integrationDiag.lastChecked")}:{" "}
                      {formatDateTime(state.checked_at, lang)}
                    </span>

                    <div className="flex flex-wrap items-center gap-3">
                      {breakerTripped && (
                        <button
                          type="button"
                          {...guardedActionProps(offlineGuard, rowLocked)}
                          onClick={(event) => void handleResetBreaker(name, event.currentTarget)}
                          className="btn btn-sm btn-tinted inline-flex items-center gap-1.5"
                        >
                          {isResetting ? (
                            <Spinner className="h-3.5 w-3.5" />
                          ) : (
                            <RefreshIcon className="h-3.5 w-3.5" />
                          )}
                          <span>
                            {isResetting
                              ? t("admin.integrationDiag.resettingBreaker")
                              : t("admin.integrationDiag.resetBreaker")}
                          </span>
                        </button>
                      )}

                      <button
                        type="button"
                        {...guardedActionProps(offlineGuard, rowLocked || inMaintenance)}
                        onClick={() => void handleTestIntegration(name)}
                        className="btn btn-sm btn-gray inline-flex items-center gap-1.5"
                      >
                        {isTesting ? (
                          <Spinner className="h-3.5 w-3.5" />
                        ) : (
                          <RefreshIcon className="h-3.5 w-3.5" />
                        )}
                        <span>
                          {isTesting
                            ? t("admin.integrationDiag.testing")
                            : t("admin.integrationDiag.testNow")}
                        </span>
                      </button>

                      <div className="flex items-center gap-2">
                        <span className="text-footnote text-label-2">
                          {t("admin.integrationDiag.maintenance")}
                        </span>
                        <Switch
                          checked={inMaintenance}
                          disabled={rowLocked || Boolean(offlineGuard?.offline)}
                          onChange={(next) => void handleToggleMaintenance(name, next)}
                          label={`${t("admin.integrationDiag.maintenance")} — ${displayName}`}
                        />
                      </div>
                    </div>
                  </div>
                </>
              ) : (
                <p className="pl-5 text-caption text-label-3">
                  {t("admin.integrationDiag.configuredViaEnv")}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Circuit-breaker tag with its cooldown. It owns the one-second timer, so a
 * ticking countdown re-renders this badge and nothing else in the tab.
 */
export const BreakerBadge = memo(function BreakerBadge({
  breaker,
  checkedAt,
}: {
  breaker: CircuitBreakerStatus;
  checkedAt: string | null | undefined;
}) {
  const { t } = useTranslation();
  const isOpen = breaker.state === "open";
  const retryAfter = isOpen ? breaker.retry_after_seconds : 0;
  // Anchored when a new reading arrives: `checkedAt` distinguishes a fresh
  // probe reporting the same number of seconds from an unchanged payload.
  const deadline = useMemo(
    () => (retryAfter > 0 ? Date.now() + retryAfter * 1_000 : null),
    [retryAfter, checkedAt],
  );
  const seconds = useVisibilityCountdown(deadline);
  const counts = { failures: breaker.failures, threshold: breaker.threshold };

  return (
    <span className={`tag tabular-nums ${isOpen ? "tag-red" : "tag-amber"}`}>
      {!isOpen
        ? t("admin.integrationDiag.breakerHalfOpen", counts)
        : seconds > 0
          ? t("admin.integrationDiag.breakerOpenRetry", { ...counts, seconds })
          : t("admin.integrationDiag.breakerOpen", counts)}
    </span>
  );
});
