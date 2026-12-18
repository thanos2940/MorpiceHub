import type {
  AdminApprovalDecisionResponse,
  AdminApprovalsResponse,
  AdminEscalation,
  AdminOverview,
  AdminQuotasResponse,
  AdminRequest,
  AdminSessionsResponse,
  AdminUser,
  DownloadRemediatePayload,
  DownloadRemediateResponse,
  DownloadTelemetry,
  IntegrationDiagnostic,
  InviteUserPayload,
  InviteUserResponse,
  PlexLibrarySection,
  RevertSharedMutationResponse,
  SharedMutationItem,
} from "../api";
import { DEFAULT_TIMEOUT_MS, request, type GetRequestOptions } from "./core";

export function adminOverview(options?: GetRequestOptions) {
  return request<AdminOverview>("/admin/overview", undefined, DEFAULT_TIMEOUT_MS, options);
}

export function testIntegration(service: string) {
  return request<IntegrationDiagnostic & { ok: boolean; service: string }>(
    `/admin/integrations/${encodeURIComponent(service)}/test`,
    { method: "POST" },
  );
}

export function resetIntegrationBreaker(service: string) {
  return request<{
    ok: boolean;
    service: string;
    previous_state: string;
    status: IntegrationDiagnostic;
  }>(`/admin/integrations/${encodeURIComponent(service)}/reset-breaker`, {
    method: "POST",
  });
}

export function setIntegrationMaintenance(service: string, maintenance: boolean) {
  return request<{
    ok: boolean;
    service: string;
    maintenance: boolean;
    status: IntegrationDiagnostic;
  }>(`/admin/integrations/${encodeURIComponent(service)}`, {
    method: "PATCH",
    body: JSON.stringify({ maintenance }),
  });
}

export function adminSessions(options?: GetRequestOptions) {
  return request<AdminSessionsResponse>("/admin/sessions", undefined, DEFAULT_TIMEOUT_MS, options);
}

export function adminApprovals(options?: GetRequestOptions) {
  return request<AdminApprovalsResponse>("/admin/approvals", undefined, DEFAULT_TIMEOUT_MS, options);
}

export function approvePulsarrRequest(requestId: string, notes?: string) {
  return request<AdminApprovalDecisionResponse>(`/admin/approvals/${requestId}/approve`, {
    method: "POST",
    body: JSON.stringify(notes?.trim() ? { notes: notes.trim() } : {}),
  });
}

export function rejectPulsarrRequest(requestId: string, notes?: string) {
  return request<AdminApprovalDecisionResponse>(`/admin/approvals/${requestId}/reject`, {
    method: "POST",
    body: JSON.stringify(notes?.trim() ? { notes: notes.trim() } : {}),
  });
}

export function adminQuotas(options?: GetRequestOptions) {
  return request<AdminQuotasResponse>("/admin/quotas", undefined, DEFAULT_TIMEOUT_MS, options);
}

export function adminDownloads(options?: GetRequestOptions) {
  return request<DownloadTelemetry>("/admin/downloads", undefined, DEFAULT_TIMEOUT_MS, options);
}

export function remediateDownload(payload: DownloadRemediatePayload) {
  return request<DownloadRemediateResponse>("/admin/downloads/remediate", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function adminSharedMutations(options?: GetRequestOptions) {
  return request<{ mutations: SharedMutationItem[] }>(
    "/admin/shared-mutations",
    undefined,
    DEFAULT_TIMEOUT_MS,
    options,
  );
}

export function revertSharedMutation(auditId: number) {
  return request<RevertSharedMutationResponse>(
    `/admin/shared-mutations/${auditId}/revert`,
    { method: "POST" },
    70_000,
  );
}

export function escalations(options?: GetRequestOptions) {
  return request<{ escalations: AdminEscalation[] }>(
    "/admin/escalations",
    undefined,
    DEFAULT_TIMEOUT_MS,
    options,
  );
}

export function updateEscalation(id: number, status: string, reply?: string | null) {
  return request<{ status: string; admin_reply?: string | null; replied_at?: string | null }>(
    `/admin/escalations/${id}`,
    {
      method: "PATCH",
      body: JSON.stringify(reply?.trim() ? { status, reply: reply.trim() } : { status }),
    },
  );
}

export function requestAudit(options?: GetRequestOptions) {
  return request<{ requests: AdminRequest[] }>("/admin/requests", undefined, DEFAULT_TIMEOUT_MS, options);
}

export function adminUsers(options?: GetRequestOptions) {
  return request<{ users: AdminUser[] }>("/admin/users", undefined, DEFAULT_TIMEOUT_MS, options);
}

export function updateAdminUser(userId: number, payload: { can_request: boolean }) {
  return request<{ ok: boolean; user: AdminUser }>(`/admin/users/${userId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function plexLibraries(options?: GetRequestOptions) {
  return request<{ libraries: PlexLibrarySection[]; email_configured: boolean }>(
    "/admin/plex/libraries",
    undefined,
    DEFAULT_TIMEOUT_MS,
    options,
  );
}

export function inviteUser(payload: InviteUserPayload) {
  return request<InviteUserResponse>("/admin/users/invite", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}
