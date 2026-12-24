import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";

import { api, type IntegrationDiagnostic } from "../../api";
import { CheckIcon, RefreshIcon, Spinner, XIcon } from "../../components/Icons";
import { Switch } from "../../components/Switch";
import type { ToastData } from "../../components/Toast";
import { resolveAdminError, resolveProbeError } from "../../utils/adminLocalization";
import { formatIntegrationName } from "../../utils/maintenanceDegraded";
import { formatDateTime } from "./adminFormatters";

export interface IntegrationsTabProps {
  integrations: Record<string, IntegrationDiagnostic>;
  lang: "el" | "en";
  onSetIntegrations: Dispatch<SetStateAction<Record<string, IntegrationDiagnostic>>>;
  onMarkLoaded: () => void;
  onReloadOverview: (force?: boolean) => void;
  /** Clears dependent tab errors and refreshes the overview after a test, maintenance toggle or breaker reset. */
  onIntegrationActionComplete?: (service: string) => void;
  onToast: (toast: ToastData | null) => void;
}

export default function IntegrationsTab({
  integrations,
  lang,
  onSetIntegrations,
  onMarkLoaded,
  onReloadOverview,
  onIntegrationActionComplete,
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
  const [testingService, setTestingService] = useState<string | null>(null);
  const [togglingMaintenance, setTogglingMaintenance] = useState<string | null>(null);
  const [resettingBreaker, setResettingBreaker] = useState<string | null>(null);
  const [forceRefreshingIntegrations, setForceRefreshingIntegrations] = useState(false);
  const actionSeqRef = useRef(0);
  const [countdownTick, setCountdownTick] = useState(0);
  const breakerSyncRef = useRef<
    Record<string, { baseSeconds: number; checkedAt: string | null | undefined; baseTick: number }>
  >({});

  const handleForceRefreshIntegrations = async () => {
    if (forceRefreshingIntegrations) return;
    const refreshSeq = ++actionSeqRef.current;
    setForceRefreshingIntegrations(true);
    try {
      const fresh = await api.integrations(true);
      if (refreshSeq !== actionSeqRef.current) return;
      onSetIntegrations(fresh);
      onMarkLoaded();
      onReloadOverview(true);
    } catch (err) {
      if (refreshSeq !== actionSeqRef.current) return;
      const resolved = resolveAdminError(err, t, t("admin.loadError"));
      onToast({
        id: `int-refresh-err-${Date.now()}`,
        type: "error",
        title: t("common.error"),
        message: resolved.message,
        diagnostic: resolved.diagnostic,
      });
    } finally {
      setForceRefreshingIntegrations(false);
    }
  };

  const handleTestIntegration = async (service: string) => {
    if (testingService || forceRefreshingIntegrations) return;
    actionSeqRef.current += 1;
    setTestingService(service);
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
      actionSeqRef.current += 1;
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
      setTestingService(null);
    }
  };

  const handleToggleMaintenance = async (service: string, next: boolean) => {
    if (togglingMaintenance || forceRefreshingIntegrations) return;
    actionSeqRef.current += 1;
    setTogglingMaintenance(service);
    try {
      const res = await api.setIntegrationMaintenance(service, next);
      actionSeqRef.current += 1;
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
      setTogglingMaintenance(null);
    }
  };

  const handleResetBreaker = async (service: string) => {
    if (resettingBreaker || forceRefreshingIntegrations) return;
    actionSeqRef.current += 1;
    setResettingBreaker(service);
    try {
      const res = await api.resetIntegrationBreaker(service);
      actionSeqRef.current += 1;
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
      setResettingBreaker(null);
    }
  };

  const entries = Object.entries(integrations);
  const activeOpenBreakers = new Set<string>();
  const remainingRetrySecondsByService: Record<string, number> = {};
  let hasActiveBreakerCountdown = false;

  for (const [name, state] of entries) {
    const breaker = state.circuit_breaker;
    if (state.configured && breaker && breaker.state === "open" && breaker.retry_after_seconds > 0) {
      activeOpenBreakers.add(name);
      const prev = breakerSyncRef.current[name];
      if (
        !prev ||
        prev.baseSeconds !== breaker.retry_after_seconds ||
        prev.checkedAt !== state.checked_at
      ) {
        breakerSyncRef.current[name] = {
          baseSeconds: breaker.retry_after_seconds,
          checkedAt: state.checked_at,
          baseTick: countdownTick,
        };
      }
      const synced = breakerSyncRef.current[name];
      const remaining = Math.max(0, synced.baseSeconds - (countdownTick - synced.baseTick));
      remainingRetrySecondsByService[name] = remaining;
      if (remaining > 0) {
        hasActiveBreakerCountdown = true;
      }
    }
  }
  for (const key of Object.keys(breakerSyncRef.current)) {
    if (!activeOpenBreakers.has(key)) {
      delete breakerSyncRef.current[key];
    }
  }

  useEffect(() => {
    if (!hasActiveBreakerCountdown) return;
    const timer = globalThis.setInterval(() => {
      setCountdownTick((tick) => tick + 1);
    }, 1_000);
    return () => globalThis.clearInterval(timer);
  }, [hasActiveBreakerCountdown]);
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
          disabled={forceRefreshingIntegrations}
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
          const remainingRetrySeconds =
            remainingRetrySecondsByService[name] ?? breaker?.retry_after_seconds ?? 0;
          const isTesting = testingService === name;
          const isToggling = togglingMaintenance === name;
          const isResetting = resettingBreaker === name;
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
                    <span
                      className={`tag tabular-nums ${
                        breaker.state === "open" ? "tag-red" : "tag-amber"
                      }`}
                    >
                      {breaker.state === "half_open"
                        ? t("admin.integrationDiag.breakerHalfOpen", {
                            failures: breaker.failures,
                            threshold: breaker.threshold,
                          })
                        : remainingRetrySeconds > 0
                          ? t("admin.integrationDiag.breakerOpenRetry", {
                              failures: breaker.failures,
                              threshold: breaker.threshold,
                              seconds: remainingRetrySeconds,
                            })
                          : t("admin.integrationDiag.breakerOpen", {
                              failures: breaker.failures,
                              threshold: breaker.threshold,
                            })}
                    </span>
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
                          disabled={
                            forceRefreshingIntegrations ||
                            isResetting ||
                            isTesting ||
                            isToggling
                          }
                          onClick={() => void handleResetBreaker(name)}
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
                        disabled={
                          forceRefreshingIntegrations ||
                          inMaintenance ||
                          isTesting ||
                          isToggling ||
                          isResetting
                        }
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
                          disabled={
                            forceRefreshingIntegrations ||
                            isToggling ||
                            isTesting ||
                            isResetting
                          }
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
