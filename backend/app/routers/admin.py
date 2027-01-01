"""Owner-only views: escalations, request history, users, approvals, quotas, downloads, diagnostics."""

from __future__ import annotations

import json
import logging
from typing import Any, Literal, NoReturn

from fastapi import APIRouter, Body, Depends, status
from pydantic import BaseModel, Field
from sqlmodel import Session, col, desc, select

from app import updater
from app.auth.deps import require_admin
from app.db import get_session, run_db
from app.errors import StructuredHTTPException, map_integration_error, retry_after_seconds
from app.integrations import onboarding
from app.integrations.base import (
    CircuitBreakerOpenError,
    IntegrationError,
    ServiceMaintenanceError,
    clear_service_caches,
    is_service_in_maintenance,
    set_service_maintenance,
)
from app.integrations.pulsarr import pulsarr
from app.models import (
    Escalation,
    EscalationStatus,
    RequestAudit,
    SharedMutationAudit,
    User,
    ensure_utc,
)
from app.routers.status import (
    INTEGRATION_CLIENTS,
    _probe_integrations,
    get_arr_health_summary,
    probe_single_integration,
    resolve_maintenance_key,
)
from app.services import admin_ops
from app.services.admin_ops import AdminOpsError

log = logging.getLogger(__name__)
router = APIRouter(tags=["admin"])

_ERROR_STATUS_MAP = {
    "bad_request": status.HTTP_400_BAD_REQUEST,
    "not_found": status.HTTP_404_NOT_FOUND,
    "unprocessable": status.HTTP_422_UNPROCESSABLE_CONTENT,
    "unavailable": status.HTTP_503_SERVICE_UNAVAILABLE,
    "upstream": status.HTTP_502_BAD_GATEWAY,
}


def _raise_http_error(exc: AdminOpsError, log_context: str | None = None) -> NoReturn:
    if isinstance(exc.cause, (ServiceMaintenanceError, CircuitBreakerOpenError)) or (
        exc.category == "upstream" and isinstance(exc.cause, IntegrationError)
    ):
        raise map_integration_error(
            exc.cause,
            fallback_error_code=exc.error_code or "error",
            fallback_detail=exc.public_message,
            maintenance_detail=exc.public_message,
            breaker_detail=exc.public_message,
            logger=log,
            log_context=log_context,
        ) from exc.cause

    if log_context and (exc.cause is not None or exc.category == "upstream"):
        log.warning("%s: %s", log_context, exc.cause or exc.message)
    code = _ERROR_STATUS_MAP.get(exc.category, status.HTTP_502_BAD_GATEWAY)
    raise StructuredHTTPException(
        status_code=code,
        error_code=exc.error_code or "error",
        detail=exc.public_message,
    ) from (exc.cause or exc)


class EscalationUpdate(BaseModel):
    status: EscalationStatus
    reply: str | None = Field(default=None, max_length=1500)


class InviteUserRequest(BaseModel):
    identifier: str = Field(default="", max_length=200)
    email: str | None = Field(default=None, max_length=200)
    library_section_ids: list[int] | None = None
    send_plex_invite: bool = True
    send_welcome_email: bool = True
    locale: Literal["el", "en"] | None = None


class AdminUserUpdate(BaseModel):
    can_request: bool


class ApprovalDecisionRequest(BaseModel):
    notes: str | None = Field(default=None, max_length=500)


class DownloadRemediateRequest(BaseModel):
    action: Literal["blocklist_and_research", "resume_torrent", "reannounce_torrent"]
    queue_id: int | None = None
    queue_ids: list[int] | None = None
    media_type: Literal["movie", "show"] | None = None
    item_id: int | None = None
    episode_ids: list[int] | None = None
    torrent_hash: str | None = None
    title: str | None = None


class IntegrationMaintenanceUpdate(BaseModel):
    maintenance: bool


@router.get("/escalations")
def escalations(
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    rows = session.exec(
        select(Escalation, User)
        .join(User, col(Escalation.user_id) == col(User.id))
        .order_by(desc(col(Escalation.created_at)))
        .limit(100)
    ).all()

    return {
        "escalations": [
            {
                "id": escalation.id,
                "user": user.username,
                "summary": escalation.summary,
                "status": escalation.status,
                "admin_reply": escalation.admin_reply,
                "replied_at": ensure_utc(escalation.replied_at).isoformat()
                if escalation.replied_at
                else None,
                "context": json.loads(escalation.context_json)
                if escalation.context_json
                else {},
                "conversation_id": escalation.conversation_id,
                "created_at": ensure_utc(escalation.created_at).isoformat(),
            }
            for escalation, user in rows
        ]
    }


@router.patch("/escalations/{escalation_id}")
async def update_escalation(
    escalation_id: int,
    payload: EscalationUpdate,
    _: User = Depends(require_admin),
) -> dict:
    try:
        res = await admin_ops.reply_to_escalation(
            None,
            escalation_id,
            status=payload.status,
            reply=payload.reply,
        )
    except AdminOpsError as exc:
        _raise_http_error(exc)
    return {
        "status": "updated",
        "admin_reply": res["admin_reply"],
        "replied_at": res["replied_at"],
    }


@router.get("/requests")
def request_audit(
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    rows = session.exec(
        select(RequestAudit, User)
        .join(User, col(RequestAudit.user_id) == col(User.id))
        .order_by(desc(col(RequestAudit.created_at)))
        .limit(100)
    ).all()

    return {
        "requests": [
            {
                "id": audit.id,
                "user": user.username,
                "title": audit.title,
                "media_type": audit.media_type,
                "result": audit.result,
                "detail": audit.detail,
                "created_at": ensure_utc(audit.created_at).isoformat(),
            }
            for audit, user in rows
        ]
    }


@router.get("/users")
def users(
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    rows = session.exec(
        select(User).order_by(desc(col(User.last_seen_at)))
    ).all()

    return {
        "users": [
            {
                "id": user.id,
                "username": user.username,
                "role": user.role,
                "locale": user.locale,
                "can_request": bool(getattr(user, "can_request", True)),
                # Whether the mappings that make tools work actually resolved.
                "linked": {
                    "tautulli": bool(user.tautulli_user_id),
                    "pulsarr": bool(user.pulsarr_user_id),
                    "plex_token": bool(user.plex_token_encrypted),
                },
                "last_seen_at": ensure_utc(user.last_seen_at).isoformat(),
            }
            for user in rows
        ]
    }


@router.patch("/users/{user_id}")
def update_user(
    user_id: int,
    payload: AdminUserUpdate,
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict:
    """Enable or disable content request permissions for a Hub user."""
    target = session.get(User, user_id)
    if target is None:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="user_not_found",
            detail="User not found",
        )
    target.can_request = bool(payload.can_request)
    session.add(target)
    session.commit()
    session.refresh(target)
    return {
        "ok": True,
        "user": {
            "id": target.id,
            "username": target.username,
            "role": target.role,
            "locale": target.locale,
            "can_request": bool(target.can_request),
            "linked": {
                "tautulli": bool(target.tautulli_user_id),
                "pulsarr": bool(target.pulsarr_user_id),
                "plex_token": bool(target.plex_token_encrypted),
            },
            "last_seen_at": ensure_utc(target.last_seen_at).isoformat(),
        },
    }


@router.get("/pulsarr/spec")
async def pulsarr_spec(_: User = Depends(require_admin)) -> dict:
    """The live Pulsarr OpenAPI paths.

    Our client's paths were derived from Pulsarr's source layout; this lets you
    confirm they match your installed version rather than trusting a comment.
    """
    if not pulsarr.configured:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="pulsarr_not_configured",
            detail="Pulsarr is not configured",
        )
    try:
        spec = await pulsarr.fetch_openapi()
    except IntegrationError as exc:
        raise map_integration_error(
            exc,
            fallback_error_code="pulsarr_spec_failed",
            logger=log,
            log_context="Pulsarr OpenAPI lookup failed",
        ) from exc

    return {"paths": sorted(spec.get("paths", {}).keys())}


@router.get("/plex/libraries")
async def plex_libraries(_: User = Depends(require_admin)) -> dict:
    """List Plex cloud library sections for the admin invite form."""
    email_configured = onboarding.welcome_email_configured()
    try:
        libraries = await onboarding.get_plex_libraries()
    except ServiceMaintenanceError as exc:
        log.info("Plex library listing skipped (maintenance mode): %s", exc)
        return {
            "libraries": [],
            "email_configured": email_configured,
            "libraries_error": {
                "error_code": "service_in_maintenance",
                "detail": exc.public_message,
            },
        }
    except IntegrationError as exc:
        mapped = map_integration_error(
            exc,
            fallback_error_code="plex_libraries_failed",
            logger=log,
            log_context="Plex library listing failed",
        )
        libraries_error: dict[str, Any] = {
            "error_code": mapped.error_code,
            "detail": str(mapped.detail),
        }
        retry_after = retry_after_seconds(exc)
        if retry_after is None and mapped.headers and "Retry-After" in mapped.headers:
            try:
                retry_after = max(0, int(mapped.headers["Retry-After"]))
            except (TypeError, ValueError):
                retry_after = None
        if retry_after is not None:
            libraries_error["retry_after"] = retry_after
        return {
            "libraries": [],
            "email_configured": email_configured,
            "libraries_error": libraries_error,
        }
    return {
        "libraries": libraries,
        "email_configured": email_configured,
    }


@router.post("/users/invite")
async def invite_user(
    payload: InviteUserRequest,
    _: User = Depends(require_admin),
) -> dict:
    """Invite a user to Plex (friend + selected libraries) and send the welcome email."""
    try:
        res = await admin_ops.invite_plex_user_and_welcome(
            identifier=payload.identifier,
            email=payload.email,
            library_section_ids=payload.library_section_ids,
            send_plex_invite=payload.send_plex_invite,
            send_welcome_email=payload.send_welcome_email,
            locale=payload.locale,
        )
    except AdminOpsError as exc:
        _raise_http_error(exc, f"Plex invite failed for {payload.identifier.strip()}")

    return {
        "ok": True,
        "plex_invited": res["plex_invited"],
        "plex_status": res["plex_status"],
        "resolved_username": res["resolved_username"],
        "resolved_email": res["resolved_email"],
        "email_sent": res["email_sent"],
        "email_reason": res["email_reason"],
    }


@router.get("/attention")
async def admin_attention(
    _: User = Depends(require_admin),
) -> dict[str, Any]:
    """Lightweight attention counts for the Admin badge — open escalations and pending approvals."""
    return await admin_ops.get_attention_counts(None)


@router.get("/summary")
async def admin_summary(
    _: User = Depends(require_admin),
) -> dict[str, Any]:
    """Lightweight Owner Ops summary: badge counts, degraded keys, and local maintenance flags."""
    return await admin_ops.get_admin_summary(None)


@router.get("/overview")
async def admin_overview(
    _: User = Depends(require_admin),
) -> dict[str, Any]:
    """Unified Owner Ops summary: escalations, approvals, downloads, streams, health, disks."""
    health = await admin_ops.get_server_health(
        None,
        include_activity=True,
        probe_integrations_fn=_probe_integrations,
        arr_health_fn=get_arr_health_summary,
    )
    return {
        "open_escalations": health["open_escalations"],
        "unresolved_escalations": health["unresolved_escalations"],
        "pending_approvals": health["pending_approvals"],
        "stuck_downloads": health["stuck_downloads"],
        "active_streams": health["active_streams"],
        "services": health["services"],
        "disks": health["disks"],
        "arr_health": health["arr_health"],
        "degraded": health["degraded"],
    }


async def _audit_integration_recovery_reset(
    *,
    admin: User,
    service: str,
    previous: dict[str, Any],
    source: Literal["integration_test", "reset_breaker"],
) -> None:
    """Persist a SharedMutationAudit entry for an integration recovery reset."""
    if admin.id is None:
        return
    audit = SharedMutationAudit(
        user_id=admin.id,
        kind="integration_breaker_reset",
        title=f"{service} circuit breaker reset",
        detail_json=json.dumps(
            {
                "service": service,
                "previous_state": previous["state"],
                "previous_failures": previous["failures"],
                "source": source,
            }
        ),
    )

    def _record_breaker_reset(session: Session) -> None:
        session.add(audit)
        session.commit()

    await run_db(_record_breaker_reset)


@router.post("/integrations/{service}/test")
async def admin_test_integration(
    service: str,
    admin: User = Depends(require_admin),
) -> dict[str, Any]:
    """Run an on-demand live probe for a single integration and refresh its cache."""
    key = service.strip().lower()
    if key not in INTEGRATION_CLIENTS:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="unknown_integration",
            detail=f"Unknown integration: {service}",
        )

    client = INTEGRATION_CLIENTS[key]
    maintenance_key = resolve_maintenance_key(key)
    if not is_service_in_maintenance(maintenance_key):
        previous = client.breaker.snapshot()
        had_recovery_state = client.has_active_recovery_state()
        client.reset_recovery_state()
        clear_service_caches(key, client)
        if maintenance_key != key:
            clear_service_caches(maintenance_key)
        if had_recovery_state:
            await _audit_integration_recovery_reset(
                admin=admin,
                service=key,
                previous=previous,
                source="integration_test",
            )

    result = await probe_single_integration(key)
    return {"ok": True, "service": key, **result}


@router.post("/integrations/{service}/reset-breaker")
async def admin_reset_integration_breaker(
    service: str,
    admin: User = Depends(require_admin),
) -> dict[str, Any]:
    """Reset a tripped circuit breaker for one integration, audit the action, and refresh status."""
    key = service.strip().lower()
    if key not in INTEGRATION_CLIENTS:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="unknown_integration",
            detail=f"Unknown integration: {service}",
        )

    client = INTEGRATION_CLIENTS[key]
    maintenance_key = resolve_maintenance_key(key)
    previous = client.breaker.snapshot()
    client.reset_recovery_state()
    clear_service_caches(key, client)
    if maintenance_key != key:
        clear_service_caches(maintenance_key)

    await _audit_integration_recovery_reset(
        admin=admin,
        service=key,
        previous=previous,
        source="reset_breaker",
    )

    fresh_status = await probe_single_integration(key)
    return {
        "ok": True,
        "service": key,
        "previous_state": previous["state"],
        "status": fresh_status,
    }


@router.patch("/integrations/{service}")
async def admin_update_integration(
    service: str,
    payload: IntegrationMaintenanceUpdate,
    admin: User = Depends(require_admin),
) -> dict[str, Any]:
    """Toggle persisted maintenance mode for one integration and record an audit entry."""
    key = service.strip().lower()
    if key not in INTEGRATION_CLIENTS:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="unknown_integration",
            detail=f"Unknown integration: {service}",
        )

    client = INTEGRATION_CLIENTS[key]
    if not client.configured:
        raise StructuredHTTPException(
            status_code=status.HTTP_409_CONFLICT,
            error_code="integration_not_configured",
            detail=f"Integration is not configured: {key}",
        )

    maintenance_key = resolve_maintenance_key(key)

    def _update_maintenance(session: Session) -> None:
        previous = set_service_maintenance(
            maintenance_key,
            payload.maintenance,
            user_id=admin.id,
            session=session,
        )

        if admin.id is not None:
            audit = SharedMutationAudit(
                user_id=admin.id,
                kind="integration_maintenance",
                title=f"{key} maintenance {'enabled' if payload.maintenance else 'disabled'}",
                detail_json=json.dumps(
                    {
                        "service": key,
                        "maintenance": bool(payload.maintenance),
                        "previous": previous,
                    }
                ),
            )
            session.add(audit)
            session.commit()

    await run_db(_update_maintenance)

    # Clear cached client and service-tagged module responses and refresh diagnostic cache.
    if not payload.maintenance:
        client.reset_recovery_state()
    clear_service_caches(key, client)
    if maintenance_key != key:
        clear_service_caches(maintenance_key)

    fresh_status = await probe_single_integration(key)
    return {
        "ok": True,
        "service": key,
        "maintenance": bool(payload.maintenance),
        "status": fresh_status,
    }


@router.get("/sessions")
async def admin_sessions(_: User = Depends(require_admin)) -> dict[str, Any]:
    """All live Tautulli streams with user, title, player, and transcode diagnosis."""
    try:
        return await admin_ops.get_live_sessions()
    except AdminOpsError as exc:
        _raise_http_error(exc, "Admin sessions lookup failed")


@router.get("/approvals")
async def admin_approvals(_: User = Depends(require_admin)) -> dict[str, Any]:
    """Pending Pulsarr approvals and approval statistics."""
    try:
        return await admin_ops.get_pulsarr_approvals(include_stats=True)
    except AdminOpsError as exc:
        _raise_http_error(exc, "Admin approvals lookup failed")


@router.post("/approvals/{request_id}/approve")
async def admin_approve_request(
    request_id: str,
    payload: ApprovalDecisionRequest | None = Body(default=None),
    _: User = Depends(require_admin),
) -> dict[str, Any]:
    """Approve a held Pulsarr request."""
    try:
        res = await admin_ops.review_pulsarr_approval(
            request_id,
            "approve",
            notes=payload.notes if payload else None,
        )
    except AdminOpsError as exc:
        _raise_http_error(exc, f"Admin approve request {request_id} failed")
    return {"ok": True, "request_id": request_id, "decision": "approved", "result": res}


@router.post("/approvals/{request_id}/reject")
async def admin_reject_request(
    request_id: str,
    payload: ApprovalDecisionRequest | None = Body(default=None),
    _: User = Depends(require_admin),
) -> dict[str, Any]:
    """Reject a held Pulsarr request."""
    try:
        res = await admin_ops.review_pulsarr_approval(
            request_id,
            "reject",
            notes=payload.notes if payload else None,
        )
    except AdminOpsError as exc:
        _raise_http_error(exc, f"Admin reject request {request_id} failed")
    return {"ok": True, "request_id": request_id, "decision": "rejected", "result": res}


@router.get("/quotas")
async def admin_quotas(
    _: User = Depends(require_admin),
) -> dict[str, Any]:
    """Per-user Pulsarr quota meters and pending-held counts across registered users."""
    return await admin_ops.get_quotas()


@router.get("/downloads")
async def admin_downloads(admin: User = Depends(require_admin)) -> dict[str, Any]:
    """All tracked Arr/qBittorrent downloads with queue IDs for admin remediation."""
    try:
        return await admin_ops.get_downloads(admin)
    except AdminOpsError as exc:
        _raise_http_error(exc, "Admin downloads lookup failed")


@router.post("/downloads/remediate")
async def admin_remediate_download(
    payload: DownloadRemediateRequest,
    _: User = Depends(require_admin),
) -> dict[str, Any]:
    """Remediate a stuck download: blocklist & re-search in Arr, or resume/reannounce in qBittorrent."""
    try:
        res = await admin_ops.remediate_download(
            action=payload.action,
            queue_id=payload.queue_id,
            queue_ids=payload.queue_ids,
            media_type=payload.media_type,
            item_id=payload.item_id,
            episode_ids=payload.episode_ids,
            torrent_hash=payload.torrent_hash,
            title=payload.title,
        )
    except AdminOpsError as exc:
        _raise_http_error(exc, "Admin download remediation failed")

    if "result" in res:
        arr_res = res["result"]
        return {
            "ok": True,
            "action": res["action"],
            "service": res["service"],
            "queue_ids": res["queue_ids"],
            **arr_res,
        }
    return res


@router.get("/shared-mutations")
def admin_shared_mutations(
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    """Audit log of shared-state mutations (subtitle timing shifts, Maintainerr rescues, etc.)."""
    rows = session.exec(
        select(SharedMutationAudit, User)
        .join(User, col(SharedMutationAudit.user_id) == col(User.id))
        .order_by(desc(col(SharedMutationAudit.created_at)), desc(col(SharedMutationAudit.id)))
        .limit(100)
    ).all()

    reverter_ids = {
        m.reverted_by_user_id for m, _ in rows if m.reverted_by_user_id is not None
    }
    reverter_names: dict[int, str] = {}
    if reverter_ids:
        for ru in session.exec(select(User).where(col(User.id).in_(reverter_ids))).all():
            if ru.id is not None:
                reverter_names[ru.id] = ru.username

    def _safe_json(raw: str | None) -> Any:
        if not raw:
            return None
        try:
            return json.loads(raw)
        except ValueError:
            return raw

    return {
        "mutations": [
            {
                "id": audit.id,
                "user_id": audit.user_id,
                "username": user.username,
                "kind": audit.kind,
                "title": audit.title,
                "media_type": audit.media_type,
                "detail": _safe_json(audit.detail_json),
                "revert_data": _safe_json(audit.revert_data_json),
                "reverted_at": ensure_utc(audit.reverted_at).isoformat()
                if audit.reverted_at
                else None,
                "reverted_by_user_id": audit.reverted_by_user_id,
                "reverted_by_username": reverter_names.get(audit.reverted_by_user_id)
                if audit.reverted_by_user_id is not None
                else None,
                "created_at": ensure_utc(audit.created_at).isoformat(),
            }
            for audit, user in rows
        ]
    }


@router.post("/shared-mutations/{audit_id}/revert")
async def admin_revert_shared_mutation(
    audit_id: int,
    admin: User = Depends(require_admin),
) -> dict[str, Any]:
    """Revert an audited shared-state mutation (e.g. negate a subtitle timing shift)."""
    try:
        res = await admin_ops.revert_subtitle_timing(None, admin, audit_id)
    except AdminOpsError as exc:
        _raise_http_error(exc, f"Admin revert shared mutation {audit_id} failed")

    return {
        "ok": True,
        "audit_id": res["audit_id"],
        "offset_ms": res["offset_ms"],
        "reverted_at": res["reverted_at"],
        "reverted_by_user_id": res["reverted_by_user_id"],
        "result": res["result"],
    }


class ApplyUpdateRequest(BaseModel):
    tag: str | None = Field(default=None, max_length=100)
    force: bool = False


@router.get("/update/status")
async def admin_update_status(_: User = Depends(require_admin)) -> dict[str, Any]:
    """Current version, latest GitHub release, and auto-updater status."""
    return await updater.get_status_async()


@router.post("/update/check")
async def admin_update_check(_: User = Depends(require_admin)) -> dict[str, Any]:
    """Force an immediate check against GitHub Releases (bypassing ETag cache)."""
    return await updater.check_for_update(bypass_etag=True)


@router.post("/update/apply")
async def admin_update_apply(
    payload: ApplyUpdateRequest | None = Body(default=None),
    _: User = Depends(require_admin),
) -> dict[str, Any]:
    """Trigger the detached update & restart worker for the latest (or specified) release."""
    req = payload or ApplyUpdateRequest()
    return await updater.trigger_update(tag=req.tag, force=req.force)
