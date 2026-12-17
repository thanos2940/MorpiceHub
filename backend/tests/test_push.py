"""Web Push: encryption, VAPID signing, subscriptions, and the ready watcher.

No network: push services are mocked with respx, and the library check the
watcher relies on is patched.
"""

import json

import httpx
import pytest
import respx
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from sqlmodel import Session, select

from app import push
from app.models import PushSubscription, ReadyWatch, RequestAudit, User

# RFC 8291 section 5: the worked example every implementation should match.
RFC_AS_PRIVATE = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"
RFC_UA_PUBLIC = (
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
)
RFC_AUTH = "BTBZMqHH6r4Tts7J_aSIgg"
RFC_SALT = "DGv6ra1nlYgDCS1FRnbzlw"
RFC_BODY = (
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocIn"
    "mYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNW"
    "QexSgSxsj_Qulcy4a-fN"
)

ENDPOINT = "https://web.push.apple.com/QGuQyavXutnMH"


def test_encrypt_matches_rfc8291_example():
    sender = ec.derive_private_key(
        int.from_bytes(push.b64url_decode(RFC_AS_PRIVATE), "big"), ec.SECP256R1()
    )
    body = push.encrypt(
        b"When I grow up, I want to be a watermelon",
        RFC_UA_PUBLIC,
        RFC_AUTH,
        salt=push.b64url_decode(RFC_SALT),
        sender_key=sender,
    )
    assert push.b64url(body) == RFC_BODY


def test_vapid_header_is_a_valid_es256_jwt():
    header = push.vapid_authorization(ENDPOINT, now=1_000_000)
    token = header.split("t=", 1)[1].split(",", 1)[0]
    key_b64 = header.split("k=", 1)[1]
    assert key_b64 == push.public_key()

    head_b64, claims_b64, sig_b64 = token.split(".")
    claims = json.loads(push.b64url_decode(claims_b64))
    assert claims["aud"] == "https://web.push.apple.com"
    assert claims["exp"] == 1_000_000 + push.JWT_LIFETIME
    assert claims["sub"]

    raw = push.b64url_decode(sig_b64)
    signature = encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big"))
    public = ec.EllipticCurvePublicKey.from_encoded_point(
        ec.SECP256R1(), push.b64url_decode(key_b64)
    )
    public.verify(signature, f"{head_b64}.{claims_b64}".encode(), ec.ECDSA(hashes.SHA256()))
    with pytest.raises(InvalidSignature):
        public.verify(signature, b"tampered", ec.ECDSA(hashes.SHA256()))


def _subscription_body(endpoint: str = ENDPOINT) -> dict:
    device = ec.generate_private_key(ec.SECP256R1())
    return {
        "endpoint": endpoint,
        "keys": {
            "p256dh": push.b64url(push._point(device.public_key())),
            "auth": push.b64url(b"0123456789abcdef"),
        },
    }


def test_subscribe_and_unsubscribe(as_viewer, viewer: User, db: Session):
    assert as_viewer.get("/api/push/key").json()["public_key"] == push.public_key()

    assert as_viewer.post("/api/push/subscribe", json=_subscription_body()).status_code == 200
    # Subscribing the same device again updates it rather than duplicating.
    assert as_viewer.post("/api/push/subscribe", json=_subscription_body()).status_code == 200
    rows = db.exec(select(PushSubscription)).all()
    assert [(r.user_id, r.endpoint) for r in rows] == [(viewer.id, ENDPOINT)]

    assert as_viewer.post("/api/push/unsubscribe", json={"endpoint": ENDPOINT}).status_code == 200
    db.expire_all()
    assert db.exec(select(PushSubscription)).all() == []


def test_subscribe_rejects_non_https_disallowed_hosts_and_bad_keys(as_viewer):
    for bad in (
        "http://fcm.googleapis.com/fcm/send/1",
        "https://evil.test/push",
        "https://127.0.0.1/push",
        "https://fcm.googleapis.com.evil.test/push",
    ):
        body = _subscription_body(bad)
        assert as_viewer.post("/api/push/subscribe", json=body).status_code == 422

    for good in (
        "https://fcm.googleapis.com/fcm/send/abc",
        "https://updates.push.services.mozilla.com/wpush/v2/abc",
        "https://wns2-par02p.notify.windows.com/w/?token=abc",
    ):
        body = _subscription_body(good)
        assert as_viewer.post("/api/push/subscribe", json=body).status_code == 200

    body = _subscription_body()
    body["keys"]["p256dh"] = "A" * 87
    assert as_viewer.post("/api/push/subscribe", json=body).status_code == 422


def test_subscribe_requires_sign_in(client):
    assert client.post("/api/push/subscribe", json=_subscription_body()).status_code == 401


@respx.mock
async def test_notify_user_delivers_and_prunes_gone_devices(viewer: User, db: Session):
    live = _subscription_body("https://fcm.googleapis.com/fcm/send/live")
    gone = _subscription_body("https://fcm.googleapis.com/fcm/send/gone")
    for body in (live, gone):
        db.add(
            PushSubscription(
                user_id=viewer.id,
                endpoint=body["endpoint"],
                p256dh=body["keys"]["p256dh"],
                auth=body["keys"]["auth"],
            )
        )
    db.commit()

    live_route = respx.post("https://fcm.googleapis.com/fcm/send/live").respond(201)
    respx.post("https://fcm.googleapis.com/fcm/send/gone").respond(410)

    delivered = await push.notify_user(viewer.id, "Τίτλος", "Κείμενο", "/requests", "t")

    assert delivered == 1
    request = live_route.calls.last.request
    assert request.headers["Content-Encoding"] == "aes128gcm"
    assert request.headers["Authorization"].startswith("vapid t=")
    db.expire_all()
    endpoints = [s.endpoint for s in db.exec(select(PushSubscription)).all()]
    assert endpoints == ["https://fcm.googleapis.com/fcm/send/live"]


@respx.mock
async def test_notify_user_survives_a_network_error(viewer: User, db: Session):
    body = _subscription_body("https://fcm.googleapis.com/fcm/send/down")
    db.add(
        PushSubscription(
            user_id=viewer.id,
            endpoint=body["endpoint"],
            p256dh=body["keys"]["p256dh"],
            auth=body["keys"]["auth"],
        )
    )
    db.commit()
    respx.post("https://fcm.googleapis.com/fcm/send/down").mock(side_effect=httpx.ConnectError("down"))
    assert await push.notify_user(viewer.id, "t", "b") == 0


async def test_deliver_uses_structured_timeout(monkeypatch: pytest.MonkeyPatch):
    from app.integrations.base import DEFAULT_CONNECT_TIMEOUT

    recorded_timeouts: list[object] = []

    class _StubClient:
        async def post(self, _url: str, **kwargs) -> httpx.Response:
            recorded_timeouts.append(kwargs.get("timeout"))
            return httpx.Response(201)

    async def fake_get_client():
        return _StubClient()

    monkeypatch.setattr(push, "get_http_client", fake_get_client)

    body = _subscription_body("https://fcm.googleapis.com/fcm/send/timeout-check")
    sub = PushSubscription(
        user_id=1,
        endpoint=body["endpoint"],
        p256dh=body["keys"]["p256dh"],
        auth=body["keys"]["auth"],
    )
    status_code, detail = await push._deliver(sub, {"title": "Hi", "body": "Test"})
    assert status_code == 201
    assert detail == ""
    assert len(recorded_timeouts) == 1
    timeout = recorded_timeouts[0]
    assert isinstance(timeout, httpx.Timeout)
    assert timeout.read == 15.0
    assert timeout.connect == DEFAULT_CONNECT_TIMEOUT


async def test_has_greek_subtitles_checks_seasons_for_series(monkeypatch: pytest.MonkeyPatch):
    from app.integrations.omnisub import omnisub

    monkeypatch.setattr(omnisub, "base_url", "http://omnisub.test:2945")

    async def fake_lookup(_query):
        return {
            "episodes": [],
            "seasons": [
                {"season": 1, "episodes": 10, "downloaded": 10, "with_subtitle": 10},
            ],
        }

    monkeypatch.setattr(omnisub, "lookup", fake_lookup)
    audit = RequestAudit(user_id=1, media_type="show", title="Severance", result="submitted")
    assert await push._has_greek_subtitles(audit, index=None) is True

    async def fake_lookup_missing(_query):
        return {
            "episodes": [],
            "seasons": [
                {"season": 1, "episodes": 10, "downloaded": 10, "with_subtitle": 0},
            ],
        }

    monkeypatch.setattr(omnisub, "lookup", fake_lookup_missing)
    assert await push._has_greek_subtitles(audit, index=None) is False


async def test_ready_watcher_notifies_only_on_transition(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    body = _subscription_body()
    db.add(
        PushSubscription(
            user_id=viewer.id, endpoint=ENDPOINT, p256dh=body["keys"]["p256dh"], auth=body["keys"]["auth"]
        )
    )
    waiting = RequestAudit(user_id=viewer.id, media_type="movie", title="Dune", result="submitted")
    already = RequestAudit(user_id=viewer.id, media_type="movie", title="Heat", result="submitted")
    db.add(waiting)
    db.add(already)
    db.commit()
    db.refresh(waiting)
    db.refresh(already)

    on_server = {"Heat"}
    sent: list[tuple[int, str]] = []

    async def fake_index():
        return None

    async def fake_available(title, year=None, media_type=None, index=None):
        return title in on_server

    async def fake_notify(user_id, title, body, url="/", tag=None):
        sent.append((user_id, body))
        return 1

    import app.routers.requests as requests_router

    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(requests_router, "is_media_available_on_server", fake_available)
    monkeypatch.setattr(push, "notify_user", fake_notify)

    # First look: Dune is missing (owed a push), Heat was already there (not).
    assert await push.check_ready_once() == 0
    states = {w.audit_id: w.state for w in db.exec(select(ReadyWatch)).all()}
    assert states == {waiting.id: "waiting", already.id: "skipped"}

    # Dune lands: exactly one notification, in the user's language.
    on_server.add("Dune")
    assert await push.check_ready_once() == 1
    assert sent == [(viewer.id, "Το «Dune» είναι πλέον διαθέσιμο στο Plex.")]

    # And never again.
    assert await push.check_ready_once() == 0
    assert len(sent) == 1


async def test_ready_watcher_is_idle_without_subscribers(viewer: User, db: Session):
    db.add(RequestAudit(user_id=viewer.id, media_type="movie", title="Dune", result="submitted"))
    db.commit()
    assert await push.check_ready_once() == 0
    assert db.exec(select(ReadyWatch)).all() == []


def test_escalation_update_notifies_the_reporter(
    as_owner, viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    from app.models import Escalation

    escalation = Escalation(user_id=viewer.id, summary="Κολλάει")
    db.add(escalation)
    db.commit()
    db.refresh(escalation)

    calls: list[tuple[int, str, int]] = []

    async def fake_notify(user_id, status, escalation_id):
        calls.append((user_id, status, escalation_id))

    monkeypatch.setattr(push, "notify_escalation", fake_notify)
    response = as_owner.patch(
        f"/api/admin/escalations/{escalation.id}", json={"status": "acknowledged"}
    )
    assert response.status_code == 200
    assert calls == [(viewer.id, "acknowledged", escalation.id)]


@respx.mock
async def test_notify_user_retries_transient_503_and_sets_high_urgency(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(push, "_DELIVERY_RETRY_DELAY", 0.0)
    body = _subscription_body("https://fcm.googleapis.com/fcm/send/flaky")
    db.add(
        PushSubscription(
            user_id=viewer.id,
            endpoint=body["endpoint"],
            p256dh=body["keys"]["p256dh"],
            auth=body["keys"]["auth"],
        )
    )
    db.commit()

    route = respx.post("https://fcm.googleapis.com/fcm/send/flaky").mock(
        side_effect=[httpx.Response(503), httpx.Response(201)]
    )
    delivered = await push.notify_user(viewer.id, "Test", "Body")
    assert delivered == 1
    assert route.call_count == 2
    assert route.calls.last.request.headers["Urgency"] == "high"


async def test_ready_watcher_retries_after_transient_push_failure(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    body = _subscription_body()
    db.add(
        PushSubscription(
            user_id=viewer.id, endpoint=ENDPOINT, p256dh=body["keys"]["p256dh"], auth=body["keys"]["auth"]
        )
    )
    audit = RequestAudit(user_id=viewer.id, media_type="movie", title="Arrival", result="submitted")
    db.add(audit)
    db.commit()
    db.refresh(audit)

    on_server: set[str] = set()
    attempts = 0

    async def fake_index():
        return None

    async def fake_available(title, year=None, media_type=None, index=None):
        return title in on_server

    async def flaky_notify(user_id, title, body, url="/", tag=None):
        nonlocal attempts
        attempts += 1
        return 0 if attempts == 1 else 1

    import app.routers.requests as requests_router

    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(requests_router, "is_media_available_on_server", fake_available)
    monkeypatch.setattr(push, "notify_user", flaky_notify)

    assert await push.check_ready_once() == 0
    on_server.add("Arrival")
    # First delivery fails transiently -> watch stays waiting so next poll retries.
    assert await push.check_ready_once() == 0
    db.expire_all()
    assert db.exec(select(ReadyWatch).where(ReadyWatch.audit_id == audit.id)).first().state == "waiting"

    # Next poll succeeds -> watch transitions to sent.
    assert await push.check_ready_once() == 1
    db.expire_all()
    assert db.exec(select(ReadyWatch).where(ReadyWatch.audit_id == audit.id)).first().state == "sent"
