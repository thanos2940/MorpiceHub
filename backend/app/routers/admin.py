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
from app.db import get_session
from app.errors import StructuredHTTPException
from app.integrations import onboarding
from app.integrations.base import IntegrationError, ServiceMaintenanceError, set_service_maintenance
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
)
from app.services import admin_ops
from app.services.admin_ops import AdminOpsError

log = logging.getLogger(__name__)
router = APIRouter(tags=["admin"])
_MISSING_HELD_CONCURRENCY = admin_ops.MISSING_HELD_CONCURRENCY


def _no_session() -> None:
    """Placeholder dependency so admin_quotas does not hold a DB session across upstream awaits."""
    return None

_ERROR_STATUS_MAP = {
    "bad_request": status.HTTP_400_BAD_REQUEST,
    "not_found": status.HTTP_404_NOT_FOUND,
    "unprocessable": status.HTTP_422_UNPROCESSABLE_ENTITY,
    "unavailable": status.HTTP_503_SERVICE_UNAVAILABLE,
    "upstream": status.HTTP_502_BAD_GATEWAY,
}


def _upstream_error_code(exc: BaseException | None, default_code: str) -> str:
    """Report maintenance-mode pauses with their own code instead of a generic failure."""
    if isinstance(exc, ServiceMaintenanceError):
        return "service_in_maintenance"
    return default_code


def _raise_http_error(exc: AdminOpsError, log_context: str | None = None) -> NoReturn:
    if isinstance(exc.cause, ServiceMaintenanceError):
        if log_context:
            log.info("%s (maintenance mode): %s", log_context, exc.cause)
        code = status.HTTP_503_SERVICE_UNAVAILABLE
    else:
        if log_context and (exc.cause is not None or exc.category == "upstream"):
            log.warning("%s: %s", log_context, exc.cause or exc.message)
        code = _ERROR_STATUS_MAP.get(exc.category, status.HTTP_502_BAD_GATEWAY)
    raise StructuredHTTPException(
        status_code=code,
        error_code=_upstream_error_code(exc.cause, exc.error_code or "error"),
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
async def escalations(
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
    session: Session = Depends(get_session),
) -> dict:
    try:
        res = await admin_ops.reply_to_escalation(
            session,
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
async def request_audit(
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
async def users(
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
async def update_user(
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
    except ServiceMaintenanceError as exc:
        log.info("Pulsarr OpenAPI lookup skipped (maintenance mode): %s", exc)
        raise StructuredHTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            error_code="service_in_maintenance",
            detail=exc.public_message,
        ) from exc
    except IntegrationError as exc:
        log.warning("Pulsarr OpenAPI lookup failed: %s", exc)
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code=_upstream_error_code(exc, "pulsarr_spec_failed"),
            detail=exc.public_message,
        ) from exc

    return {"paths": sorted(spec.get("paths", {}).keys())}


@router.get("/plex/libraries")
async def plex_libraries(_: User = Depends(require_admin)) -> dict:
    """List Plex cloud library sections for the admin invite form."""
    try:
        libraries = await onboarding.get_plex_libraries()
    except ServiceMaintenanceError as exc:
        log.info("Plex library listing skipped (maintenance mode): %s", exc)
        raise StructuredHTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            error_code="service_in_maintenance",
            detail=exc.public_message,
        ) from exc
    except IntegrationError as exc:
        log.warning("Plex library listing failed: %s", exc)
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code=_upstream_error_code(exc, "plex_libraries_failed"),
            detail=exc.public_message,
        ) from exc
    return {
        "libraries": libraries,
        "email_configured": onboarding.welcome_email_configured(),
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


@router.get("/overview")
async def admin_overview(
    admin: User = Depends(require_admin),
) -> dict[str, Any]:
    """Unified Owner Ops summary: escalations, approvals, downloads, streams, health, disks."""
    health = await admin_ops.get_server_health(
        admin,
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


@router.post("/integrations/{service}/test")
async def admin_test_integration(
    service: str,
    _: User = Depends(require_admin),
) -> dict[str, Any]:
    """Run an on-demand live probe for a single integration and refresh its cache."""
    key = service.strip().lower()
    if key not in INTEGRATION_CLIENTS:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="unknown_integration",
            detail=f"Unknown integration: {service}",
        )
    result = await probe_single_integration(key, reset_breaker=True)
    return {"ok": True, "service": key, **result}


@router.post("/integrations/{service}/reset-breaker")
async def admin_reset_integration_breaker(
    service: str,
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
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
    previous = client.breaker.snapshot()
    client.breaker.reset()

    if admin.id is not None:
        audit = SharedMutationAudit(
            user_id=admin.id,
            kind="integration_breaker_reset",
            title=f"{key} circuit breaker reset",
            detail_json=json.dumps(
                {
                    "service": key,
                    "previous_state": previous["state"],
                    "previous_failures": previous["failures"],
                }
            ),
        )
        session.add(audit)
        session.commit()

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
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    """Toggle persisted maintenance mode for one integration and record an audit entry."""
    key = service.strip().lower()
    if key not in INTEGRATION_CLIENTS:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="unknown_integration",
            detail=f"Unknown integration: {service}",
        )

    previous = set_service_maintenance(
        key,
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

    # Clear cached client responses where relevant and refresh diagnostic cache.
    client = INTEGRATION_CLIENTS[key]
    if not payload.maintenance:
        client.breaker.reset()
    for attr in dir(client):
        fn = getattr(client, attr, None)
        if callable(fn) and hasattr(fn, "cache_clear"):
            try:
                fn.cache_clear()
            except Exception:  # noqa: BLE001
                pass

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
    if not pulsarr.configured:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="pulsarr_not_configured",
            detail="Pulsarr is not configured",
        )
    notes = payload.notes.strip() if payload and payload.notes else None
    try:
        res = await pulsarr.approve_request(request_id, notes=notes)
    except ServiceMaintenanceError as exc:
        log.info("Admin approve request %s skipped (maintenance mode): %s", request_id, exc)
        raise StructuredHTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            error_code="service_in_maintenance",
            detail=exc.public_message,
        ) from exc
    except IntegrationError as exc:
        log.warning("Admin approve request %s failed: %s", request_id, exc)
        code = status.HTTP_404_NOT_FOUND if exc.status_code == 404 else status.HTTP_502_BAD_GATEWAY
        err_code = (
            "approval_not_found"
            if exc.status_code == 404
            else _upstream_error_code(exc, "approval_action_failed")
        )
        raise StructuredHTTPException(
            status_code=code,
            error_code=err_code,
            detail=exc.public_message,
        ) from exc
    return {"ok": True, "request_id": request_id, "decision": "approved", "result": res}


@router.post("/approvals/{request_id}/reject")
async def admin_reject_request(
    request_id: str,
    payload: ApprovalDecisionRequest | None = Body(default=None),
    _: User = Depends(require_admin),
) -> dict[str, Any]:
    """Reject a held Pulsarr request."""
    if not pulsarr.configured:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="pulsarr_not_configured",
            detail="Pulsarr is not configured",
        )
    notes = payload.notes.strip() if payload and payload.notes else None
    try:
        res = await pulsarr.reject_request(request_id, notes=notes)
    except ServiceMaintenanceError as exc:
        log.info("Admin reject request %s skipped (maintenance mode): %s", request_id, exc)
        raise StructuredHTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            error_code="service_in_maintenance",
            detail=exc.public_message,
        ) from exc
    except IntegrationError as exc:
        log.warning("Admin reject request %s failed: %s", request_id, exc)
        code = status.HTTP_404_NOT_FOUND if exc.status_code == 404 else status.HTTP_502_BAD_GATEWAY
        err_code = (
            "approval_not_found"
            if exc.status_code == 404
            else _upstream_error_code(exc, "approval_action_failed")
        )
        raise StructuredHTTPException(
            status_code=code,
            error_code=err_code,
            detail=exc.public_message,
        ) from exc
    return {"ok": True, "request_id": request_id, "decision": "rejected", "result": res}


@router.get("/quotas")
async def admin_quotas(
    _: User = Depends(require_admin),
    _session: Any = Depends(_no_session),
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
async def admin_shared_mutations(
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
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    """Revert an audited shared-state mutation (e.g. negate a subtitle timing shift)."""
    try:
        res = await admin_ops.revert_subtitle_timing(session, admin, audit_id)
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
    return updater.get_status()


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
