"""Web Push: encryption, VAPID signing, subscriptions, and the ready watcher.

No network: push services are mocked with respx, and the library check the
watcher relies on is patched.
"""

import asyncio
import json
import threading
from datetime import timedelta

import httpx
import pytest
import respx
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from sqlalchemy import event
from sqlmodel import Session, select

from app import push
from app.models import PushSubscription, ReadyWatch, RequestAudit, User, utcnow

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

    async def fake_available(
        title, year=None, media_type=None, index=None, *, season=None, tmdb_id=None, tvdb_id=None
    ):
        return title in on_server

    async def fake_notify(user_id, title, body, url="/", tag=None):
        sent.append((user_id, body))
        return 1

    import app.routers.requests as requests_router

    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", fake_available)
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

    async def fake_available(
        title, year=None, media_type=None, index=None, *, season=None, tmdb_id=None, tvdb_id=None
    ):
        return title in on_server

    async def flaky_notify(user_id, title, body, url="/", tag=None):
        nonlocal attempts
        attempts += 1
        return 0 if attempts == 1 else 1

    import app.routers.requests as requests_router

    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", fake_available)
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


async def test_check_ready_once_filters_request_audit_by_date_in_sql(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    body = _subscription_body()
    db.add(
        PushSubscription(
            user_id=viewer.id, endpoint=ENDPOINT, p256dh=body["keys"]["p256dh"], auth=body["keys"]["auth"]
        )
    )
    old_audit = RequestAudit(
        user_id=viewer.id,
        media_type="movie",
        title="Ancient Movie",
        result="submitted",
        created_at=utcnow() - push.READY_WATCH_WINDOW - timedelta(days=2),
    )
    recent_audit = RequestAudit(
        user_id=viewer.id,
        media_type="movie",
        title="Recent Movie",
        result="submitted",
        created_at=utcnow() - timedelta(days=1),
    )
    db.add(old_audit)
    db.add(recent_audit)
    db.commit()
    db.refresh(old_audit)
    db.refresh(recent_audit)

    executed_sql: list[str] = []

    def _capture_sql(_conn, _cursor, statement, _parameters, _context, _executemany):
        executed_sql.append(statement)

    async def fake_index():
        return None

    async def fake_available(
        title, year=None, media_type=None, index=None, *, season=None, tmdb_id=None, tvdb_id=None
    ):
        return False

    import app.routers.requests as requests_router

    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", fake_available)

    event.listen(push.engine, "before_cursor_execute", _capture_sql)
    try:
        assert await push.check_ready_once() == 0
    finally:
        event.remove(push.engine, "before_cursor_execute", _capture_sql)

    audit_queries = [
        sql for sql in executed_sql if "FROM request_audit" in sql and "created_at >=" in sql
    ]
    assert audit_queries, f"Expected SQL created_at filter in queries: {executed_sql}"

    db.expire_all()
    watches = {w.audit_id: w.state for w in db.exec(select(ReadyWatch)).all()}
    assert watches == {recent_audit.id: "waiting"}


async def test_no_open_sessions_during_network_awaits(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    import app.routers.requests as requests_router
    from app.integrations.omnisub import omnisub

    live = _subscription_body("https://fcm.googleapis.com/fcm/send/live-session-test")
    gone = _subscription_body("https://fcm.googleapis.com/fcm/send/gone-session-test")
    for body in (live, gone):
        db.add(
            PushSubscription(
                user_id=viewer.id,
                endpoint=body["endpoint"],
                p256dh=body["keys"]["p256dh"],
                auth=body["keys"]["auth"],
            )
        )
    a1 = RequestAudit(user_id=viewer.id, media_type="movie", title="Interstellar", result="submitted")
    a2 = RequestAudit(user_id=viewer.id, media_type="movie", title="Memento", result="submitted")
    db.add(a1)
    db.add(a2)
    db.commit()
    db.refresh(a1)
    db.refresh(a2)
    db.add(ReadyWatch(audit_id=a1.id, state="waiting"))
    db.add(ReadyWatch(audit_id=a2.id, state="waiting"))
    db.commit()

    # Only a session opened on the event loop thread can be held across an await.
    # Ones run through `run_db` live and die on a worker thread, so another
    # notification's network call may overlap them without holding them open.
    loop_thread = threading.get_ident()
    active_sessions = 0
    observed_during_io: list[tuple[str, int]] = []
    real_session = push.Session

    class TrackingSession(real_session):
        def __enter__(self):
            nonlocal active_sessions
            self._on_loop = threading.get_ident() == loop_thread
            active_sessions += self._on_loop
            return super().__enter__()

        def __exit__(self, *args):
            nonlocal active_sessions
            try:
                return super().__exit__(*args)
            finally:
                active_sessions -= self._on_loop

    async def fake_index():
        observed_during_io.append(("build_availability_index", active_sessions))

    async def fake_warm(titles, **_kwargs):
        observed_during_io.append(("warm_plex_lookups", active_sessions))

    async def fake_available(
        title, year=None, media_type=None, index=None, *, season=None, tmdb_id=None, tvdb_id=None
    ):
        observed_during_io.append((f"available:{title}", active_sessions))
        return True

    async def fake_has_subs(audit, index):
        observed_during_io.append((f"subs:{audit.title}", active_sessions))
        return True

    async def fake_deliver(subscription, message):
        observed_during_io.append((f"deliver:{subscription.endpoint}", active_sessions))
        if subscription.endpoint.endswith("gone-session-test"):
            return 410, "gone"
        return 201, ""

    monkeypatch.setattr(push, "Session", TrackingSession)
    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(requests_router, "warm_plex_lookups", fake_warm)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", fake_available)
    monkeypatch.setattr(type(omnisub), "configured", property(lambda self: True))
    monkeypatch.setattr(push, "_has_greek_subtitles", fake_has_subs)
    monkeypatch.setattr(push, "_deliver", fake_deliver)

    sent = await push.check_ready_once()
    assert sent == 2
    assert active_sessions == 0
    assert observed_during_io, "Expected network hooks to be invoked"
    assert all(count == 0 for _, count in observed_during_io), (
        f"Expected 0 open sessions during network awaits, saw: {observed_during_io}"
    )

    db.expire_all()
    assert {w.audit_id: w.state for w in db.exec(select(ReadyWatch)).all()} == {
        a1.id: "sent",
        a2.id: "sent",
    }
    remaining = db.exec(select(PushSubscription)).all()
    assert [s.endpoint for s in remaining] == ["https://fcm.googleapis.com/fcm/send/live-session-test"]
    assert remaining[0].last_success_at is not None


async def test_notify_user_delivers_concurrently_and_batches_single_commit(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    endpoints = [
        "https://fcm.googleapis.com/fcm/send/dev-1",
        "https://fcm.googleapis.com/fcm/send/dev-2",
        "https://fcm.googleapis.com/fcm/send/dev-gone",
    ]
    for ep in endpoints:
        body = _subscription_body(ep)
        db.add(
            PushSubscription(
                user_id=viewer.id,
                endpoint=body["endpoint"],
                p256dh=body["keys"]["p256dh"],
                auth=body["keys"]["auth"],
            )
        )
    db.commit()

    in_flight = 0
    max_in_flight = 0
    all_started = asyncio.Event()
    commit_count = 0
    real_session = push.Session

    class CountingSession(real_session):
        def commit(self):
            nonlocal commit_count
            commit_count += 1
            return super().commit()

    async def fake_deliver(subscription, message):
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        if in_flight >= 3:
            all_started.set()
        try:
            await asyncio.wait_for(all_started.wait(), timeout=1.0)
        finally:
            in_flight -= 1
        if subscription.endpoint.endswith("dev-gone"):
            return 410, "gone"
        return 201, ""

    monkeypatch.setattr(push, "Session", CountingSession)
    monkeypatch.setattr(push, "_deliver", fake_deliver)

    delivered = await push.notify_user(viewer.id, "Title", "Body", "/requests", "tag")
    assert delivered == 2
    assert max_in_flight == 3
    assert commit_count == 1

    db.expire_all()
    remaining = db.exec(select(PushSubscription)).all()
    assert sorted(s.endpoint for s in remaining) == [
        "https://fcm.googleapis.com/fcm/send/dev-1",
        "https://fcm.googleapis.com/fcm/send/dev-2",
    ]
    assert all(s.last_success_at is not None for s in remaining)


async def test_check_ready_once_warms_plex_checks_subs_concurrently_and_commits_once(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    import app.routers.requests as requests_router
    from app.integrations.omnisub import omnisub

    body = _subscription_body()
    db.add(
        PushSubscription(
            user_id=viewer.id, endpoint=ENDPOINT, p256dh=body["keys"]["p256dh"], auth=body["keys"]["auth"]
        )
    )
    titles = ["Indexed Movie", "Fallback One", "Fallback Two"]
    audits = []
    for title in titles:
        audit = RequestAudit(user_id=viewer.id, media_type="movie", title=title, result="submitted")
        db.add(audit)
        audits.append(audit)
    db.commit()
    for audit in audits:
        db.refresh(audit)
        db.add(ReadyWatch(audit_id=audit.id, state="waiting"))
    db.commit()

    class FakeIndex:
        def has(self, title, year=None, media_type=None):
            return title == "Indexed Movie"

    warmed_titles: list[str] = []
    sub_in_flight = 0
    sub_max_in_flight = 0
    all_subs_started = asyncio.Event()
    commit_count = 0
    real_session = push.Session

    class CountingSession(real_session):
        def commit(self):
            nonlocal commit_count
            commit_count += 1
            return super().commit()

    async def fake_index():
        return FakeIndex()

    async def fake_warm(titles_list, **_kwargs):
        warmed_titles.extend(titles_list)

    async def fake_available(
        title, year=None, media_type=None, index=None, *, season=None, tmdb_id=None, tvdb_id=None
    ):
        return True

    async def fake_has_subs(audit, index):
        nonlocal sub_in_flight, sub_max_in_flight
        sub_in_flight += 1
        sub_max_in_flight = max(sub_max_in_flight, sub_in_flight)
        if sub_in_flight >= 3:
            all_subs_started.set()
        try:
            await asyncio.wait_for(all_subs_started.wait(), timeout=1.0)
        finally:
            sub_in_flight -= 1
        return True

    async def fake_notify(user_id, title, body, url="/", tag=None):
        return 1

    monkeypatch.setattr(push, "Session", CountingSession)
    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(requests_router, "warm_plex_lookups", fake_warm)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", fake_available)
    monkeypatch.setattr(type(omnisub), "configured", property(lambda self: True))
    monkeypatch.setattr(push, "_has_greek_subtitles", fake_has_subs)
    monkeypatch.setattr(push, "notify_user", fake_notify)

    sent = await push.check_ready_once()
    assert sent == 3
    assert warmed_titles == ["Fallback One", "Fallback Two"]
    assert sub_max_in_flight == 3
    assert commit_count == 1

    db.expire_all()
    assert all(w.state == "sent" for w in db.exec(select(ReadyWatch)).all())


async def test_unsubscribe_during_inflight_io_tolerates_missing_rows_and_marks_sent(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    import app.routers.requests as requests_router

    # Part A: notify_user tolerates subscriptions deleted while _deliver is in flight.
    sub_ok = _subscription_body("https://fcm.googleapis.com/fcm/send/unsub-ok")
    sub_gone = _subscription_body("https://fcm.googleapis.com/fcm/send/unsub-gone")
    for body in (sub_ok, sub_gone):
        db.add(
            PushSubscription(
                user_id=viewer.id,
                endpoint=body["endpoint"],
                p256dh=body["keys"]["p256dh"],
                auth=body["keys"]["auth"],
            )
        )
    db.commit()

    async def fake_deliver_and_unsub(subscription, message):
        with Session(push.engine) as s:
            row = s.get(PushSubscription, subscription.id)
            if row is not None:
                s.delete(row)
                s.commit()
        return (410, "gone") if subscription.endpoint.endswith("unsub-gone") else (201, "")

    monkeypatch.setattr(push, "_deliver", fake_deliver_and_unsub)
    delivered = await push.notify_user(viewer.id, "Title", "Body")
    assert delivered == 1
    db.expire_all()
    assert db.exec(select(PushSubscription)).all() == []

    # Part B: check_ready_once marks watch as sent if user unsubscribes while notify_user runs.
    sub_body = _subscription_body("https://fcm.googleapis.com/fcm/send/unsub-ready")
    sub = PushSubscription(
        user_id=viewer.id,
        endpoint=sub_body["endpoint"],
        p256dh=sub_body["keys"]["p256dh"],
        auth=sub_body["keys"]["auth"],
    )
    audit = RequestAudit(user_id=viewer.id, media_type="movie", title="Oppenheimer", result="submitted")
    db.add(sub)
    db.add(audit)
    db.commit()
    db.refresh(sub)
    db.refresh(audit)
    db.add(ReadyWatch(audit_id=audit.id, state="waiting"))
    db.commit()

    async def fake_index():
        return None

    async def fake_available(
        title, year=None, media_type=None, index=None, *, season=None, tmdb_id=None, tvdb_id=None
    ):
        return True

    async def fake_notify_unsub(user_id, title, body, url="/", tag=None):
        with Session(push.engine) as s:
            row = s.get(PushSubscription, sub.id)
            if row is not None:
                s.delete(row)
                s.commit()
        return 0

    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", fake_available)
    monkeypatch.setattr(push, "notify_user", fake_notify_unsub)

    assert await push.check_ready_once() == 0
    db.expire_all()
    watch = db.get(ReadyWatch, audit.id)
    assert watch is not None and watch.state == "sent" and watch.notified_at is not None


async def test_check_ready_once_isolates_plex_and_omnisub_failures(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    import app.routers.requests as requests_router
    from app.integrations.omnisub import omnisub

    body = _subscription_body()
    db.add(
        PushSubscription(
            user_id=viewer.id, endpoint=ENDPOINT, p256dh=body["keys"]["p256dh"], auth=body["keys"]["auth"]
        )
    )
    plex_fail = RequestAudit(user_id=viewer.id, media_type="movie", title="PlexFail", result="submitted")
    sub_fail = RequestAudit(user_id=viewer.id, media_type="movie", title="SubFail", result="submitted")
    good = RequestAudit(user_id=viewer.id, media_type="movie", title="GoodMovie", result="submitted")
    for a in (plex_fail, sub_fail, good):
        db.add(a)
    db.commit()
    for a in (plex_fail, sub_fail, good):
        db.refresh(a)
        db.add(ReadyWatch(audit_id=a.id, state="waiting"))
    db.commit()

    fail_flags = {"plex": True, "sub": True}
    notified: list[str] = []

    async def fake_index():
        return None

    async def fake_available(
        title, year=None, media_type=None, index=None, *, season=None, tmdb_id=None, tvdb_id=None
    ):
        if title == "PlexFail" and fail_flags["plex"]:
            raise RuntimeError("plex boom")
        return True

    async def fake_has_subs(audit, index):
        if audit.title == "SubFail" and fail_flags["sub"]:
            raise RuntimeError("omnisub boom")
        return True

    async def fake_notify(user_id, title, body, url="/", tag=None):
        notified.append(body)
        return 1

    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", fake_available)
    monkeypatch.setattr(type(omnisub), "configured", property(lambda self: True))
    monkeypatch.setattr(push, "_has_greek_subtitles", fake_has_subs)
    monkeypatch.setattr(push, "notify_user", fake_notify)

    # First poll: GoodMovie succeeds; PlexFail and SubFail are isolated and stay waiting.
    assert await push.check_ready_once() == 1
    assert len(notified) == 1 and "GoodMovie" in notified[0]
    db.expire_all()
    states = {w.audit_id: w.state for w in db.exec(select(ReadyWatch)).all()}
    assert states == {plex_fail.id: "waiting", sub_fail.id: "waiting", good.id: "sent"}

    # Second poll: transient errors clear -> failed items retry and succeed.
    fail_flags["plex"] = False
    fail_flags["sub"] = False
    assert await push.check_ready_once() == 2
    db.expire_all()
    states = {w.audit_id: w.state for w in db.exec(select(ReadyWatch)).all()}
    assert states == {plex_fail.id: "sent", sub_fail.id: "sent", good.id: "sent"}


async def test_ready_watcher_skips_partial_tv_show_and_notifies_when_complete(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    import app.media_requests as media_requests
    import app.routers.requests as requests_router

    body = _subscription_body()
    db.add(
        PushSubscription(
            user_id=viewer.id, endpoint=ENDPOINT, p256dh=body["keys"]["p256dh"], auth=body["keys"]["auth"]
        )
    )
    audit = RequestAudit(
        user_id=viewer.id,
        media_type="show",
        title="Severance",
        result="submitted",
        detail=json.dumps({"year": 2022, "tvdb_id": 371980}),
    )
    db.add(audit)
    db.commit()
    db.refresh(audit)
    db.add(ReadyWatch(audit_id=audit.id, state="waiting"))
    db.commit()

    def _make_index(*, complete: bool) -> media_requests._AvailabilityIndex:
        idx = media_requests._AvailabilityIndex()
        idx.add(
            "Severance",
            2022,
            "show",
            has_file=True,
            monitored=True,
            tvdb_id=371980,
            is_complete=complete,
        )
        return idx

    current_index = _make_index(complete=False)
    warmed: list[str] = []
    sent: list[str] = []

    async def fake_index():
        return current_index

    async def fake_warm(titles, **_kwargs):
        warmed.extend(titles)

    async def fake_plex_has(_title, _year, _media_type):
        return True  # Plex sees partial episodes on disk

    async def fake_notify(_user_id, _title, msg_body, url="/", tag=None):
        sent.append(msg_body)
        return 1

    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(requests_router, "warm_plex_lookups", fake_warm)
    monkeypatch.setattr(media_requests, "_plex_has_title", fake_plex_has)
    monkeypatch.setattr(push, "notify_user", fake_notify)

    # Partial show in Sonarr must NOT trigger a ready notification or Plex fallback.
    assert await push.check_ready_once() == 0
    assert sent == []
    assert warmed == []
    db.expire_all()
    assert db.get(ReadyWatch, audit.id).state == "waiting"

    # Once all episodes land in Sonarr, notify exactly once.
    current_index = _make_index(complete=True)
    assert await push.check_ready_once() == 1
    assert len(sent) == 1 and "Severance" in sent[0]
    db.expire_all()
    assert db.get(ReadyWatch, audit.id).state == "sent"


async def test_ready_watcher_respects_requested_season_metadata(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    import app.media_requests as media_requests
    import app.routers.requests as requests_router

    body = _subscription_body()
    db.add(
        PushSubscription(
            user_id=viewer.id, endpoint=ENDPOINT, p256dh=body["keys"]["p256dh"], auth=body["keys"]["auth"]
        )
    )
    season_audit = RequestAudit(
        user_id=viewer.id,
        media_type="show",
        title="Andor",
        result="submitted",
        detail=json.dumps({"year": 2022, "season": 1, "tvdb_id": 393189}),
    )
    full_audit = RequestAudit(
        user_id=viewer.id,
        media_type="show",
        title="Andor",
        result="submitted",
        detail=json.dumps({"year": 2022, "tvdb_id": 393189}),
    )
    db.add(season_audit)
    db.add(full_audit)
    db.commit()
    db.refresh(season_audit)
    db.refresh(full_audit)
    db.add(ReadyWatch(audit_id=season_audit.id, state="waiting"))
    db.add(ReadyWatch(audit_id=full_audit.id, state="waiting"))
    db.commit()

    idx = media_requests._AvailabilityIndex()
    idx.add(
        "Andor",
        2022,
        "show",
        has_file=True,
        monitored=True,
        tvdb_id=393189,
        seasons=[
            {
                "seasonNumber": 1,
                "monitored": True,
                "statistics": {"episodeCount": 12, "episodeFileCount": 12},
            },
            {
                "seasonNumber": 2,
                "monitored": True,
                "statistics": {"episodeCount": 12, "episodeFileCount": 0},
            },
        ],
        is_complete=False,
    )

    sent: list[str] = []

    async def fake_index():
        return idx

    async def fake_plex_has(_title, _year, _media_type):
        return False

    async def fake_notify(_user_id, _title, msg_body, url="/", tag=None):
        sent.append(msg_body)
        return 1

    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(media_requests, "_plex_has_title", fake_plex_has)
    monkeypatch.setattr(push, "notify_user", fake_notify)

    # Season 1 is complete so the season-1 audit notifies, while the whole-show audit stays waiting.
    assert await push.check_ready_once() == 1
    assert len(sent) == 1 and "Andor" in sent[0]
    db.expire_all()
    states = {w.audit_id: w.state for w in db.exec(select(ReadyWatch)).all()}
    assert states == {season_audit.id: "sent", full_audit.id: "waiting"}


async def test_ready_watcher_distinguishes_same_title_remake_by_year(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    import app.media_requests as media_requests
    import app.routers.requests as requests_router

    body = _subscription_body()
    db.add(
        PushSubscription(
            user_id=viewer.id, endpoint=ENDPOINT, p256dh=body["keys"]["p256dh"], auth=body["keys"]["auth"]
        )
    )
    remake_audit = RequestAudit(
        user_id=viewer.id,
        media_type="movie",
        title="Dune",
        result="submitted",
        detail=json.dumps({"year": 2021}),
    )
    db.add(remake_audit)
    db.commit()
    db.refresh(remake_audit)
    db.add(ReadyWatch(audit_id=remake_audit.id, state="waiting"))
    db.commit()

    idx = media_requests._AvailabilityIndex()
    idx.add("Dune", 1984, "movie", has_file=True, monitored=True, tmdb_id=841)

    sent: list[str] = []

    async def fake_index():
        return idx

    async def fake_plex_has(_title, _year, _media_type):
        return False

    async def fake_notify(_user_id, _title, msg_body, url="/", tag=None):
        sent.append(msg_body)
        return 1

    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(media_requests, "_plex_has_title", fake_plex_has)
    monkeypatch.setattr(push, "notify_user", fake_notify)

    # 1984 original must not satisfy the 2021 remake request.
    assert await push.check_ready_once() == 0
    assert sent == []
    db.expire_all()
    assert db.get(ReadyWatch, remake_audit.id).state == "waiting"

    # Once the 2021 remake is added with a file, notify.
    idx.add("Dune", 2021, "movie", has_file=True, monitored=True, tmdb_id=438631)
    assert await push.check_ready_once() == 1
    assert len(sent) == 1 and "Dune" in sent[0]
    db.expire_all()
    assert db.get(ReadyWatch, remake_audit.id).state == "sent"


async def test_ready_watcher_handles_malformed_and_non_dict_audit_detail(
    viewer: User, db: Session, monkeypatch: pytest.MonkeyPatch
):
    import app.routers.requests as requests_router

    body = _subscription_body()
    db.add(
        PushSubscription(
            user_id=viewer.id, endpoint=ENDPOINT, p256dh=body["keys"]["p256dh"], auth=body["keys"]["auth"]
        )
    )
    bad_json = RequestAudit(
        user_id=viewer.id,
        media_type="movie",
        title="Legacy One",
        result="submitted",
        detail="{not valid json",
    )
    non_dict = RequestAudit(
        user_id=viewer.id,
        media_type="movie",
        title="Legacy Two",
        result="submitted",
        detail='["unexpected", "list"]',
    )
    db.add(bad_json)
    db.add(non_dict)
    db.commit()
    db.refresh(bad_json)
    db.refresh(non_dict)
    db.add(ReadyWatch(audit_id=bad_json.id, state="waiting"))
    db.add(ReadyWatch(audit_id=non_dict.id, state="waiting"))
    db.commit()

    seen_calls: list[tuple[str, int | None, int | None, int | None, int | None]] = []

    async def fake_index():
        return None

    async def fake_complete(
        title, year=None, media_type=None, index=None, *, season=None, tmdb_id=None, tvdb_id=None
    ):
        seen_calls.append((title, year, season, tmdb_id, tvdb_id))
        return True

    async def fake_notify(_user_id, _title, _msg_body, url="/", tag=None):
        return 1

    monkeypatch.setattr(requests_router, "build_availability_index", fake_index)
    monkeypatch.setattr(requests_router, "is_media_complete_on_server", fake_complete)
    monkeypatch.setattr(push, "notify_user", fake_notify)

    assert await push.check_ready_once() == 2
    assert sorted(seen_calls) == [
        ("Legacy One", None, None, None, None),
        ("Legacy Two", None, None, None, None),
    ]
    db.expire_all()
    assert all(w.state == "sent" for w in db.exec(select(ReadyWatch)).all())

