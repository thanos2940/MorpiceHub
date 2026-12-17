"""Owner-only views: escalations, request history, users, approvals, quotas, downloads, diagnostics."""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any, Literal

from fastapi import APIRouter, Body, Depends, status
from pydantic import BaseModel, Field
from sqlmodel import Session, col, desc, select

from app import push, subtitles, updater
from app.auth.deps import require_admin
from app.db import get_session
from app.errors import StructuredHTTPException
from app.integrations import onboarding
from app.integrations.arr import radarr, sonarr
from app.integrations.base import (
    IntegrationError,
    ServiceMaintenanceError,
    sanitize_error_message,
    set_service_maintenance,
)
from app.integrations.downloads import get_filtered_download_telemetry
from app.integrations.omnisub import OmnisubError, OmnisubMaintenanceError, omnisub
from app.integrations.pulsarr import pulsarr
from app.integrations.qbittorrent import qbittorrent
from app.integrations.tautulli import normalise_session, tautulli
from app.models import (
    Escalation,
    EscalationStatus,
    RequestAudit,
    SharedMutationAudit,
    User,
    ensure_utc,
    utcnow,
)
from app.redaction import redact_secrets
from app.routers.requests import _matches_title
from app.routers.status import (
    INTEGRATION_CLIENTS,
    _probe_integrations,
    get_arr_health_summary,
    get_disk_metrics,
    probe_single_integration,
)

log = logging.getLogger(__name__)
router = APIRouter(tags=["admin"])


def _upstream_error_code(exc: Exception, default_code: str) -> str:
    if isinstance(exc, (ServiceMaintenanceError, OmnisubMaintenanceError)):
        return "service_in_maintenance"
    return default_code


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
    escalation = session.get(Escalation, escalation_id)
    if escalation is None:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="escalation_not_found",
            detail="Escalation not found",
        )

    previous = escalation.status
    escalation.status = payload.status
    clean_reply = (payload.reply or "").strip()
    new_reply = bool(clean_reply and clean_reply != (escalation.admin_reply or ""))
    if clean_reply:
        escalation.admin_reply = clean_reply
        escalation.replied_at = utcnow()
    session.add(escalation)
    session.commit()
    if new_reply:
        await push.notify_escalation(
            escalation.user_id,
            str(getattr(payload.status, "value", payload.status)),
            escalation.id,
            reply=clean_reply,
        )
    elif previous != payload.status:
        # Let the person who reported it know it is being looked at.
        await push.notify_escalation(
            escalation.user_id,
            str(getattr(payload.status, "value", payload.status)),
            escalation.id,
        )
    return {
        "status": "updated",
        "admin_reply": escalation.admin_reply,
        "replied_at": ensure_utc(escalation.replied_at).isoformat()
        if escalation.replied_at
        else None,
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
    except IntegrationError as exc:
        log.warning("Pulsarr OpenAPI lookup failed: %s", exc)
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code=_upstream_error_code(exc, "pulsarr_unavailable"),
            detail=exc.public_message,
        ) from exc

    return {"paths": sorted(spec.get("paths", {}).keys())}


@router.get("/plex/libraries")
async def plex_libraries(_: User = Depends(require_admin)) -> dict:
    """List Plex cloud library sections for the admin invite form."""
    try:
        libraries = await onboarding.get_plex_libraries()
    except IntegrationError as exc:
        log.warning("Plex library listing failed: %s", exc)
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code=_upstream_error_code(exc, "plex_unavailable"),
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
    identifier = payload.identifier.strip()
    explicit_email = (payload.email or "").strip() or None

    if payload.send_plex_invite and not identifier:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="invite_identifier_required",
            detail="Plex username or email is required.",
        )
    if not payload.send_plex_invite and not payload.send_welcome_email:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="invite_action_required",
            detail="Select at least one action (Plex invite or welcome email).",
        )

    plex_invited = False
    plex_status: str | None = None
    resolved_username: str | None = identifier if identifier and "@" not in identifier else None
    resolved_email: str | None = explicit_email or (identifier if "@" in identifier else None)

    if payload.send_plex_invite:
        try:
            invite_res = await onboarding.invite_plex_user(
                identifier=identifier,
                library_section_ids=payload.library_section_ids,
            )
        except IntegrationError as exc:
            log.warning("Plex invite failed for %s: %s", identifier, exc)
            if exc.status_code == 404:
                code = status.HTTP_404_NOT_FOUND
                err_code = "invite_user_not_found"
            elif exc.status_code == 422:
                code = status.HTTP_422_UNPROCESSABLE_ENTITY
                err_code = "invite_invalid_target"
            else:
                code = status.HTTP_502_BAD_GATEWAY
                err_code = _upstream_error_code(exc, "invite_plex_failed")
            raise StructuredHTTPException(
                status_code=code,
                error_code=err_code,
                detail=exc.public_message,
            ) from exc

        plex_invited = True
        plex_status = invite_res.get("status")
        if invite_res.get("username"):
            resolved_username = invite_res["username"]
        if not explicit_email and invite_res.get("email"):
            resolved_email = invite_res["email"]

    email_sent = False
    email_reason: str | None = None
    if payload.send_welcome_email:
        if not resolved_email or "@" not in resolved_email:
            email_reason = "missing_email"
            if not payload.send_plex_invite:
                raise StructuredHTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    error_code="invite_email_required",
                    detail="A valid email address is required to send the welcome guide.",
                )
        else:
            try:
                if payload.locale:
                    await onboarding.send_welcome_email(resolved_email, locale=payload.locale)
                else:
                    await onboarding.send_welcome_email(resolved_email)
                email_sent = True
            except IntegrationError as exc:
                log.warning("Welcome email send failed for %s: %s", resolved_email, exc)
                email_reason = "send_failed"
                if not payload.send_plex_invite:
                    raise StructuredHTTPException(
                        status_code=status.HTTP_502_BAD_GATEWAY,
                        error_code=_upstream_error_code(exc, "invite_email_failed"),
                        detail=exc.public_message,
                    ) from exc

    return {
        "ok": True,
        "plex_invited": plex_invited,
        "plex_status": plex_status,
        "resolved_username": resolved_username,
        "resolved_email": resolved_email,
        "email_sent": email_sent,
        "email_reason": email_reason,
    }


async def _empty_list() -> list:
    return []


async def _empty_dict() -> dict:
    return {}


@router.get("/overview")
async def admin_overview(
    admin: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    """Unified Owner Ops summary: escalations, approvals, downloads, streams, health, disks."""
    open_escalations = len(
        session.exec(
            select(Escalation.id).where(Escalation.status == EscalationStatus.OPEN)
        ).all()
    )
    unresolved_escalations = len(
        session.exec(
            select(Escalation.id).where(Escalation.status != EscalationStatus.RESOLVED)
        ).all()
    )

    approvals_res, downloads_res, activity_res, services_res, arr_health_res = await asyncio.gather(
        pulsarr.get_all_pending_approvals() if pulsarr.configured else _empty_list(),
        get_filtered_download_telemetry(admin)
        if (qbittorrent.configured or radarr.configured or sonarr.configured)
        else _empty_dict(),
        tautulli.get_activity() if tautulli.configured else _empty_dict(),
        _probe_integrations(),
        get_arr_health_summary(),
        return_exceptions=True,
    )

    degraded: dict[str, str] = {}

    if isinstance(approvals_res, Exception):
        sanitized = sanitize_error_message(approvals_res)
        log.warning("Admin overview failed to load Pulsarr approvals: %s", sanitized)
        degraded["pulsarr"] = sanitized

    if isinstance(downloads_res, Exception):
        sanitized = sanitize_error_message(downloads_res)
        source = (
            downloads_res.service
            if isinstance(downloads_res, IntegrationError) and downloads_res.service
            else "downloads"
        )
        log.warning("Admin overview failed to load downloads (%s): %s", source, sanitized)
        degraded[source] = sanitized
    elif isinstance(downloads_res, dict) and isinstance(downloads_res.get("degraded"), dict):
        for src, err_msg in downloads_res["degraded"].items():
            degraded.setdefault(str(src), sanitize_error_message(err_msg))

    if isinstance(activity_res, Exception):
        sanitized = sanitize_error_message(activity_res)
        log.warning("Admin overview failed to load Tautulli activity: %s", sanitized)
        degraded["tautulli"] = sanitized

    if isinstance(services_res, Exception):
        sanitized = sanitize_error_message(services_res)
        log.warning("Admin overview failed to probe integrations: %s", sanitized)
        degraded["integrations"] = sanitized

    if isinstance(arr_health_res, Exception):
        sanitized = sanitize_error_message(arr_health_res)
        log.warning("Admin overview failed to load Arr health: %s", sanitized)
        degraded["arr_health"] = sanitized
    elif isinstance(arr_health_res, dict) and isinstance(arr_health_res.get("degraded"), dict):
        for src, err_msg in arr_health_res["degraded"].items():
            degraded.setdefault(str(src), sanitize_error_message(err_msg))

    pending_approvals = len(approvals_res) if isinstance(approvals_res, list) else 0
    stuck_downloads = (
        int(downloads_res.get("stuck_count") or 0)
        if isinstance(downloads_res, dict)
        else 0
    )
    sessions_list = (
        (activity_res.get("sessions") or [])
        if isinstance(activity_res, dict)
        else []
    )
    services = services_res if isinstance(services_res, dict) else {}
    arr_health = (
        arr_health_res
        if isinstance(arr_health_res, dict)
        else {"radarr": [], "sonarr": [], "degraded": {}}
    )
    disks = get_disk_metrics()

    return {
        "open_escalations": open_escalations,
        "unresolved_escalations": unresolved_escalations,
        "pending_approvals": pending_approvals,
        "stuck_downloads": stuck_downloads,
        "active_streams": len(sessions_list),
        "services": services,
        "disks": disks,
        "arr_health": arr_health,
        "degraded": degraded,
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
    result = await probe_single_integration(key)
    return {"ok": True, "service": key, **result}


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
    if not tautulli.configured:
        return {"available": False, "sessions": [], "server_load": None}

    try:
        activity, load = await asyncio.gather(
            tautulli.get_activity(),
            tautulli.get_server_load(),
        )
    except IntegrationError as exc:
        log.warning("Admin sessions lookup failed: %s", exc)
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code=_upstream_error_code(exc, "sessions_unavailable"),
            detail=exc.public_message,
        ) from exc

    sessions = [
        normalise_session(s, include_identity=True)
        for s in (activity or {}).get("sessions", [])
    ]
    return {"available": True, "sessions": sessions, "server_load": load}


@router.get("/approvals")
async def admin_approvals(_: User = Depends(require_admin)) -> dict[str, Any]:
    """Pending Pulsarr approvals and approval statistics."""
    if not pulsarr.configured:
        return {"configured": False, "approvals": [], "stats": {}}

    approvals_res, stats_res = await asyncio.gather(
        pulsarr.get_all_pending_approvals(),
        pulsarr.get_approval_stats(),
        return_exceptions=True,
    )
    if isinstance(approvals_res, IntegrationError):
        log.warning("Admin approvals lookup failed: %s", approvals_res)
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code=_upstream_error_code(approvals_res, "approvals_unavailable"),
            detail=approvals_res.public_message,
        ) from approvals_res
    if isinstance(approvals_res, Exception):
        log.warning(
            "Admin approvals lookup failed: %s", redact_secrets(str(approvals_res))
        )
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code="approvals_unavailable",
            detail="[pulsarr] request failed",
        ) from approvals_res

    stats = stats_res if isinstance(stats_res, dict) else {}
    return {"configured": True, "approvals": approvals_res, "stats": stats}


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
    except IntegrationError as exc:
        log.warning("Admin approve request %s failed: %s", request_id, exc)
        if exc.status_code == 404:
            code = status.HTTP_404_NOT_FOUND
            err_code = "approval_not_found"
        else:
            code = status.HTTP_502_BAD_GATEWAY
            err_code = _upstream_error_code(exc, "approval_action_failed")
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
    except IntegrationError as exc:
        log.warning("Admin reject request %s failed: %s", request_id, exc)
        if exc.status_code == 404:
            code = status.HTTP_404_NOT_FOUND
            err_code = "approval_not_found"
        else:
            code = status.HTTP_502_BAD_GATEWAY
            err_code = _upstream_error_code(exc, "approval_action_failed")
        raise StructuredHTTPException(
            status_code=code,
            error_code=err_code,
            detail=exc.public_message,
        ) from exc
    return {"ok": True, "request_id": request_id, "decision": "rejected", "result": res}


@router.get("/quotas")
async def admin_quotas(
    _: User = Depends(require_admin),
    session: Session = Depends(get_session),
) -> dict[str, Any]:
    """Per-user Pulsarr quota meters and pending-held counts across registered users."""
    db_users = session.exec(select(User).order_by(col(User.username))).all()
    if not pulsarr.configured:
        return {
            "configured": False,
            "users": [
                {
                    "user_id": u.id,
                    "username": u.username,
                    "pulsarr_user_id": u.pulsarr_user_id,
                    "can_request": bool(getattr(u, "can_request", True)),
                    "quota": None,
                }
                for u in db_users
            ],
        }

    # Lazily map any unmapped Hub users in a single list_users() call.
    unmapped = [u for u in db_users if not u.pulsarr_user_id]
    if unmapped:
        try:
            p_users = await pulsarr.list_users()
            by_uuid = {
                str(pu.get("plex_uuid") or pu.get("plexUuid") or "").strip().lower(): str(pu["id"])
                for pu in p_users
                if isinstance(pu, dict) and pu.get("id") is not None
            }
            by_name: dict[str, str] = {}
            for pu in p_users:
                if not isinstance(pu, dict) or pu.get("id") is None:
                    continue
                for field_name in ("name", "username"):
                    val = str(pu.get(field_name) or "").strip().lower()
                    if val:
                        by_name.setdefault(val, str(pu["id"]))
            changed = False
            for u in unmapped:
                matched_id = by_uuid.get((u.plex_uuid or "").strip().lower()) or by_name.get(
                    (u.username or "").strip().lower()
                )
                if matched_id:
                    u.pulsarr_user_id = matched_id
                    session.add(u)
                    changed = True
            if changed:
                session.commit()
        except Exception as exc:  # noqa: BLE001
            log.warning("Could not refresh Pulsarr user mappings: %s", exc)

    pids = [str(u.pulsarr_user_id) for u in db_users if u.pulsarr_user_id]
    bulk_map: dict[str, dict[str, Any]] = {}
    if pids:
        try:
            bulk_map = await pulsarr.get_bulk_quota_status(pids)
        except Exception as exc:  # noqa: BLE001
            log.warning("Bulk quota fetch failed: %s", exc)

    # Ensure pending_held counts exist even when the bulk endpoint returned raw status only.
    missing_held_pids = [
        pid
        for pid in pids
        if not (
            isinstance(bulk_map.get(pid), dict)
            and (
                isinstance(bulk_map[pid].get("movie"), dict)
                or isinstance(bulk_map[pid].get("show"), dict)
                or "pending_held" in bulk_map[pid]
            )
        )
    ]
    held_by_pid: dict[str, dict[str, int]] = {}
    if missing_held_pids:
        held_results = await asyncio.gather(
            *(pulsarr.get_pending_held_count(pid) for pid in missing_held_pids),
            return_exceptions=True,
        )
        for pid, hres in zip(missing_held_pids, held_results, strict=True):
            if isinstance(hres, dict):
                held_by_pid[pid] = {
                    "movie": int(hres.get("movie") or 0),
                    "show": int(hres.get("show") or 0),
                }

    items: list[dict[str, Any]] = []
    for u in db_users:
        pid = str(u.pulsarr_user_id) if u.pulsarr_user_id else None
        raw_q = bulk_map.get(pid) if pid else None
        if isinstance(raw_q, dict) and (
            isinstance(raw_q.get("movie"), dict) or isinstance(raw_q.get("show"), dict)
        ):
            held = {
                "movie": int((raw_q.get("movie") or {}).get("pending_held") or 0),
                "show": int((raw_q.get("show") or {}).get("pending_held") or 0),
            }
        elif pid and pid in held_by_pid:
            held = held_by_pid[pid]
        elif isinstance(raw_q, dict) and isinstance(raw_q.get("pending_held"), dict):
            held = raw_q["pending_held"]
        else:
            held = {"movie": 0, "show": 0}

        items.append(
            {
                "user_id": u.id,
                "username": u.username,
                "role": u.role,
                "pulsarr_user_id": pid,
                "can_request": bool(getattr(u, "can_request", True)),
                "quota": raw_q,
                "pending_held": held,
            }
        )
    return {"configured": True, "users": items}


@router.get("/downloads")
async def admin_downloads(admin: User = Depends(require_admin)) -> dict[str, Any]:
    """All tracked Arr/qBittorrent downloads with queue IDs for admin remediation."""
    if not (qbittorrent.configured or radarr.configured or sonarr.configured):
        return {
            "available": False,
            "active_count": 0,
            "stuck_count": 0,
            "needs_owner_count": 0,
            "downloads": [],
        }

    telemetry, rad_queue, son_queue = await asyncio.gather(
        get_filtered_download_telemetry(admin),
        radarr.get_queue() if radarr.configured else _empty_list(),
        sonarr.get_queue() if sonarr.configured else _empty_list(),
        return_exceptions=True,
    )
    if isinstance(telemetry, IntegrationError):
        log.warning("Admin downloads lookup failed: %s", telemetry)
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code=_upstream_error_code(telemetry, "downloads_unavailable"),
            detail=telemetry.public_message,
        ) from telemetry
    if isinstance(telemetry, Exception):
        log.warning(
            "Admin downloads lookup failed: %s", redact_secrets(str(telemetry))
        )
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code="downloads_unavailable",
            detail="[downloads] request failed",
        ) from telemetry

    rad_records = rad_queue if isinstance(rad_queue, list) else []
    son_records = son_queue if isinstance(son_queue, list) else []

    by_hash: dict[str, list[dict[str, Any]]] = {}
    for media_type, records in (("movie", rad_records), ("show", son_records)):
        for rec in records:
            if not isinstance(rec, dict):
                continue
            dl_id = str(rec.get("downloadId") or "").strip().lower()
            if dl_id:
                by_hash.setdefault(dl_id, []).append({"media_type": media_type, **rec})

    for dl in telemetry.get("downloads") or []:
        dl_hash = str(dl.get("hash") or "").strip().lower()
        matches = by_hash.get(dl_hash, []) if dl_hash else []
        if not matches:
            target_records = rad_records if dl.get("media_type") == "movie" else son_records
            dl_title = str(dl.get("title") or dl.get("name") or "")
            for rec in target_records:
                entity = rec.get("movie" if dl.get("media_type") == "movie" else "series") or {}
                rec_title = str(entity.get("title") or rec.get("title") or "")
                if dl_title and rec_title and _matches_title(dl_title, rec_title):
                    matches.append({"media_type": dl.get("media_type"), **rec})

        if matches:
            first = matches[0]
            qids = [int(m["id"]) for m in matches if m.get("id") is not None]
            dl["queue_ids"] = qids
            dl["queue_id"] = qids[0] if qids else None
            dl["item_id"] = (
                first.get("movieId")
                or (first.get("movie") or {}).get("id")
                or first.get("seriesId")
                or (first.get("series") or {}).get("id")
            )
            ep_ids = [
                int(m.get("episodeId") or (m.get("episode") or {}).get("id"))
                for m in matches
                if (m.get("episodeId") or (m.get("episode") or {}).get("id")) is not None
            ]
            if ep_ids:
                dl["episode_ids"] = ep_ids

    return telemetry


@router.post("/downloads/remediate")
async def admin_remediate_download(
    payload: DownloadRemediateRequest,
    _: User = Depends(require_admin),
) -> dict[str, Any]:
    """Remediate a stuck download: blocklist & re-search in Arr, or resume/reannounce in qBittorrent."""
    if payload.action in {"resume_torrent", "reannounce_torrent"}:
        if not qbittorrent.configured:
            raise StructuredHTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                error_code="qbittorrent_not_configured",
                detail="qBittorrent is not configured",
            )
        torrent_hash = (payload.torrent_hash or "").strip().lower()
        if not torrent_hash and payload.title:
            try:
                found = await qbittorrent.find_download(payload.title)
            except IntegrationError as exc:
                raise StructuredHTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    error_code=_upstream_error_code(exc, "remediate_failed"),
                    detail=exc.public_message,
                ) from exc
            torrent_hash = str((found or {}).get("hash") or "").strip().lower()
        if not torrent_hash:
            raise StructuredHTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                error_code="torrent_identifier_required",
                detail="torrent_hash or matching title is required",
            )

        try:
            ok = (
                await qbittorrent.resume_torrent(torrent_hash)
                if payload.action == "resume_torrent"
                else await qbittorrent.reannounce_torrent(torrent_hash)
            )
        except IntegrationError as exc:
            raise StructuredHTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                error_code=_upstream_error_code(exc, "remediate_failed"),
                detail=exc.public_message,
            ) from exc
        if not ok:
            raise StructuredHTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                error_code="remediate_failed",
                detail=f"qBittorrent {payload.action} failed",
            )
        return {"ok": True, "action": payload.action, "hash": torrent_hash}

    # blocklist_and_research
    if not radarr.configured and not sonarr.configured:
        raise StructuredHTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            error_code="arr_not_configured",
            detail="Radarr and Sonarr are not configured",
        )

    if payload.queue_id is not None and payload.media_type in {"movie", "show"}:
        client = radarr if payload.media_type == "movie" else sonarr
        if not client.configured:
            raise StructuredHTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                error_code="arr_not_configured",
                detail=f"{client.name.capitalize()} is not configured",
            )
        try:
            res = await client.blocklist_and_research(
                payload.queue_id,
                item_id=payload.item_id,
                episode_ids=payload.episode_ids,
            )
        except IntegrationError as exc:
            log.warning("Admin blocklist_and_research failed: %s", exc)
            raise StructuredHTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                error_code=_upstream_error_code(exc, "remediate_failed"),
                detail=exc.public_message,
            ) from exc
        if not res.get("ok"):
            raise StructuredHTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                error_code="remediate_failed",
                detail="Failed to blocklist queue item",
            )
        return {"ok": True, "action": payload.action, "service": client.name, **res}

    # Resolve matching queue record(s) from Radarr/Sonarr by queue_id, torrent_hash, or title.
    target_hash = (payload.torrent_hash or "").strip().lower()
    target_title = (payload.title or "").strip()

    arr_queries: list[tuple[Any, str]] = []
    if radarr.configured and payload.media_type in {None, "movie"}:
        arr_queries.append((radarr, "movie"))
    if sonarr.configured and payload.media_type in {None, "show"}:
        arr_queries.append((sonarr, "show"))

    candidates: list[tuple[Any, str, dict[str, Any]]] = []
    arr_errors: list[IntegrationError] = []
    if arr_queries:
        queue_results = await asyncio.gather(
            *(client.get_queue() for client, _ in arr_queries),
            return_exceptions=True,
        )
        for (client, mtype), result in zip(arr_queries, queue_results):
            if isinstance(result, IntegrationError):
                log.warning("Failed to fetch %s queue during remediation: %s", client.name, result)
                arr_errors.append(result)
                continue
            if isinstance(result, Exception):
                raise result
            for rec in result or []:
                candidates.append((client, mtype, rec))

    if arr_queries and len(arr_errors) == len(arr_queries):
        detail = "; ".join(exc.public_message for exc in arr_errors)
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code=_upstream_error_code(arr_errors[0], "remediate_failed"),
            detail=detail,
        ) from arr_errors[0]

    matched: list[tuple[Any, str, dict[str, Any]]] = []
    for client, mtype, rec in candidates:
        if payload.queue_id is not None and rec.get("id") == payload.queue_id:
            matched.append((client, mtype, rec))
        elif target_hash and str(rec.get("downloadId") or "").strip().lower() == target_hash:
            matched.append((client, mtype, rec))
        elif target_title:
            entity = rec.get("movie" if mtype == "movie" else "series") or {}
            rec_title = str(entity.get("title") or rec.get("title") or "")
            if rec_title and _matches_title(target_title, rec_title):
                matched.append((client, mtype, rec))

    if not matched:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="queue_item_not_found",
            detail="Matching queue item not found",
        )

    primary_client, primary_type, first_rec = matched[0]
    same_client = [(c, r) for c, _, r in matched if c is primary_client]
    qids = [int(r["id"]) for _, r in same_client if r.get("id") is not None]
    if not qids:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="queue_item_not_found",
            detail="Queue item has no id",
        )

    item_id = payload.item_id
    if item_id is None:
        if primary_type == "movie":
            item_id = first_rec.get("movieId") or (first_rec.get("movie") or {}).get("id")
        else:
            item_id = first_rec.get("seriesId") or (first_rec.get("series") or {}).get("id")

    ep_ids = list(payload.episode_ids or [])
    if primary_type == "show" and not ep_ids:
        for _, r in same_client:
            ep_id = r.get("episodeId") or (r.get("episode") or {}).get("id")
            if ep_id is not None:
                ep_ids.append(int(ep_id))

    try:
        # Delete any secondary records sharing a season pack first, then blocklist & research once.
        for extra_qid in qids[1:]:
            await primary_client.delete_queue_item(
                extra_qid, remove_from_client=True, blocklist=True
            )
        res = await primary_client.blocklist_and_research(
            qids[0],
            item_id=item_id,
            episode_ids=ep_ids or None,
        )
    except IntegrationError as exc:
        log.warning("Admin queue remediation failed: %s", exc)
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code=_upstream_error_code(exc, "remediate_failed"),
            detail=exc.public_message,
        ) from exc

    if not res.get("ok"):
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code="remediate_failed",
            detail="Failed to blocklist queue item",
        )
    return {
        "ok": True,
        "action": payload.action,
        "service": primary_client.name,
        "queue_ids": qids,
        **res,
    }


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
    audit = session.get(SharedMutationAudit, audit_id)
    if audit is None:
        raise StructuredHTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            error_code="mutation_not_found",
            detail="Mutation audit record not found",
        )
    if audit.reverted_at is not None:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="mutation_already_reverted",
            detail="This mutation has already been reverted",
        )
    if audit.kind != "subtitle_timing":
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="mutation_revert_unsupported",
            detail=f"Automatic revert is not supported for '{audit.kind}' mutations",
        )
    if not omnisub.configured:
        raise StructuredHTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            error_code="omnisub_not_configured",
            detail="Omnisub is not configured on this server",
        )

    def _parse(raw: str | None) -> dict[str, Any]:
        if not raw:
            return {}
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else {}
        except ValueError:
            return {}

    data = {**_parse(audit.detail_json), **_parse(audit.revert_data_json)}
    if "offset_ms" in data and data["offset_ms"] is not None:
        orig_offset = int(data["offset_ms"])
    elif "amount_ms" in data and data["amount_ms"] is not None:
        amt = int(data["amount_ms"])
        direction = data.get("direction")
        if direction == "early":
            orig_offset = abs(amt)
        elif direction == "late":
            orig_offset = -abs(amt)
        else:
            orig_offset = amt
    else:
        raise StructuredHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            error_code="mutation_missing_metadata",
            detail="Audit record is missing offset_ms / amount_ms metadata",
        )

    revert_offset = -orig_offset
    raw_item = data.get("item") if isinstance(data.get("item"), dict) else {}
    item = {
        "media_type": raw_item.get("media_type") or audit.media_type or data.get("media_type") or "movie",
        "title": raw_item.get("title") or audit.title,
        "year": raw_item.get("year") if raw_item.get("year") is not None else data.get("year"),
        "tmdb_id": raw_item.get("tmdb_id") if raw_item.get("tmdb_id") is not None else data.get("tmdb_id"),
        "tvdb_id": raw_item.get("tvdb_id") if raw_item.get("tvdb_id") is not None else data.get("tvdb_id"),
    }
    season = data.get("season")
    episode = data.get("episode")

    try:
        result = await subtitles.shift_timing(item, season, episode, revert_offset)
    except OmnisubError as exc:
        log.warning("Admin revert shared mutation %s failed: %s", audit_id, exc)
        raise StructuredHTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            error_code=_upstream_error_code(exc, "mutation_revert_failed"),
            detail=exc.public_message,
        ) from exc

    audit.reverted_at = utcnow()
    audit.reverted_by_user_id = admin.id
    session.add(audit)
    session.commit()
    session.refresh(audit)

    return {
        "ok": True,
        "audit_id": audit.id,
        "offset_ms": revert_offset,
        "reverted_at": ensure_utc(audit.reverted_at).isoformat(),
        "reverted_by_user_id": audit.reverted_by_user_id,
        "result": result,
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
