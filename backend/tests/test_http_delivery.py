"""How responses leave the building: caching, compression, and the SPA fallback.

These are the rules a deploy quietly breaks. A stale `index.html` keeps serving
last week's bundle; a cacheable `/api` response hands one user's downloads to
the next person through the proxy; a compressed SSE stream makes the assistant
look hung.
"""

from __future__ import annotations

import gzip
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from starlette.middleware.gzip import GZipResponder

from app.config import settings
from app.main import SPAStaticFiles, _preferred_encodings, app


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("index.html", "no-cache"),
        ("sw.js", "no-cache"),
        ("manifest.webmanifest", "no-cache"),
        ("manifest.json", "no-cache"),
        ("index-DtTdjkJB.js", "public, max-age=31536000, immutable"),
        ("index-BXKRQftd.css", "public, max-age=31536000, immutable"),
        ("logo-a1b2c3d4.png", "public, max-age=31536000, immutable"),
        ("favicon.ico", "public, max-age=86400"),
        ("icon-192.png", "public, max-age=86400"),
    ],
)
def test_asset_names_map_to_the_right_cache_policy(name: str, expected: str):
    """Hashed names may be cached forever; unhashed ones may not."""
    hashed = bool(SPAStaticFiles._HASHED.search(name))
    revalidate = name in SPAStaticFiles._ALWAYS_REVALIDATE or name.endswith(".html")

    if expected == "no-cache":
        assert revalidate
    elif "immutable" in expected:
        assert hashed and not revalidate
    else:
        assert not hashed and not revalidate


def test_api_responses_are_never_cached(client: TestClient):
    """Per-user payloads must not sit in a shared proxy cache."""
    assert client.get("/api/health").headers["cache-control"] == "no-store"
    assert client.get("/api/config").headers["cache-control"] == "no-store"


def test_api_404_stays_json(client: TestClient):
    response = client.get("/api/does-not-exist")
    assert response.status_code == 404
    assert response.json()["detail"] == "Not found"


def test_json_is_compressed_when_the_client_asks(client: TestClient):
    """Guides are the largest anonymous payload; phones should not pay full price."""
    plain = client.get("/api/guides?locale=el", headers={"Accept-Encoding": "identity"})
    assert plain.status_code == 200

    compressed = client.get(
        "/api/guides?locale=el",
        headers={"Accept-Encoding": "gzip"},
    )
    assert compressed.status_code == 200
    # TestClient transparently decodes, so compare the encoding header itself.
    assert compressed.headers.get("content-encoding") == "gzip"
    assert compressed.json() == plain.json()


def test_event_streams_are_excluded_from_compression():
    """A compressed SSE body can sit in a proxy buffer until the answer is over."""
    from app.main import app

    gzip_layer = next(
        m for m in app.user_middleware if "GZip" in m.cls.__name__
    )
    excluded = gzip_layer.kwargs["exclude_content_types"]
    assert "text/event-stream" in excluded


def test_insecure_secret_list_covers_both_shipped_defaults():
    """The value in config.py and the placeholder in .env.example."""
    from app.main import INSECURE_SECRETS

    assert "insecure-development-secret" in INSECURE_SECRETS  # config default
    assert "change-me" in INSECURE_SECRETS  # .env.example placeholder
    # The suite runs with a real secret, so nothing should be flagged here.
    assert settings.session_secret not in INSECURE_SECRETS


@pytest.mark.parametrize(
    ("header", "expected"),
    [
        ("", []),
        ("identity", []),
        ("br, gzip", ["br", "gzip"]),
        ("gzip, br", ["br", "gzip"]),
        ("gzip, deflate, br", ["br", "gzip"]),
        ("gzip", ["gzip"]),
        ("br", ["br"]),
        ("br;q=0.5, gzip;q=0.9", ["gzip", "br"]),
        ("br;q=0, gzip", ["gzip"]),
        ("br, gzip;q=0", ["br"]),
        ("br;q=0, gzip;q=0", []),
        ("*", ["br", "gzip"]),
        ("br;q=0, *", ["gzip"]),
        ("BR;Q=1.0, GZIP;q=0.8", ["br", "gzip"]),
    ],
)
def test_preferred_encodings_negotiation(header: str, expected: list[str]):
    assert _preferred_encodings(header) == expected


@pytest.fixture
def precompressed_client(tmp_path: Path, monkeypatch):
    """Mount SPAStaticFiles against a temp dist dir with precompressed sidecars."""
    dist_dir = tmp_path / "dist"
    assets_dir = dist_dir / "assets"
    assets_dir.mkdir(parents=True)

    index_raw = (
        "<!doctype html><html><head><title>MorpiceHub</title></head>"
        "<body>" + ("<div id='root'>MorpiceHub</div>" * 60) + "</body></html>\n"
    ).encode("utf-8")
    vendor_raw = ("export const vendor = '" + ("V" * 2048) + "';\n").encode("utf-8")
    entry_raw = ("export const app = '" + ("A" * 2048) + "';\n").encode("utf-8")
    css_raw = (".card { color: #fff; background: #111; }\n" * 120).encode("utf-8")
    sw_raw = ("self.addEventListener('fetch', () => {});\n" * 80).encode("utf-8")
    only_gz_raw = ("export const onlyGz = '" + ("G" * 2048) + "';\n").encode("utf-8")
    no_sidecar_raw = ("export const plain = '" + ("P" * 2048) + "';\n").encode("utf-8")
    icon_raw = b"\x89PNG\r\n\x1a\n" + (b"\x00" * 256)

    # Distinct deterministic bytes for .br sidecars (shorter than .gz and raw).
    files = {
        dist_dir / "index.html": (index_raw, b"BR_INDEX_PAYLOAD" * 4, gzip.compress(index_raw, 9)),
        dist_dir / "sw.js": (sw_raw, b"BR_SW_PAYLOAD" * 4, gzip.compress(sw_raw, 9)),
        assets_dir / "vendor-AbCd1234.js": (
            vendor_raw,
            b"BR_VENDOR_PAYLOAD" * 4,
            gzip.compress(vendor_raw, 9),
        ),
        assets_dir / "index-EfGh5678.js": (
            entry_raw,
            b"BR_ENTRY_PAYLOAD" * 4,
            gzip.compress(entry_raw, 9),
        ),
        assets_dir / "index-IjKl9012.css": (
            css_raw,
            b"BR_CSS_PAYLOAD" * 4,
            gzip.compress(css_raw, 9),
        ),
    }

    for path, (raw, br_bytes, gz_bytes) in files.items():
        path.write_bytes(raw)
        Path(f"{path}.br").write_bytes(br_bytes)
        Path(f"{path}.gz").write_bytes(gz_bytes)

    only_gz_path = assets_dir / "onlygz-MnOp3456.js"
    only_gz_path.write_bytes(only_gz_raw)
    Path(f"{only_gz_path}.gz").write_bytes(gzip.compress(only_gz_raw, 9))

    no_sidecar_path = assets_dir / "plain-QrSt7890.js"
    no_sidecar_path.write_bytes(no_sidecar_raw)

    (dist_dir / "icon-192.png").write_bytes(icon_raw)

    monkeypatch.setattr(settings, "static_dir", dist_dir)
    orig_routes = list(app.router.routes)
    app.router.routes[:] = [r for r in orig_routes if getattr(r, "name", None) != "spa"]
    app.mount("/", SPAStaticFiles(directory=dist_dir, html=True), name="spa")
    try:
        yield TestClient(app), dist_dir
    finally:
        app.router.routes[:] = orig_routes


@pytest.mark.parametrize(
    ("url", "rel_path", "expected_ct", "expected_cc"),
    [
        (
            "/assets/vendor-AbCd1234.js",
            "assets/vendor-AbCd1234.js",
            "javascript",
            "public, max-age=31536000, immutable",
        ),
        (
            "/assets/index-EfGh5678.js",
            "assets/index-EfGh5678.js",
            "javascript",
            "public, max-age=31536000, immutable",
        ),
        (
            "/assets/index-IjKl9012.css",
            "assets/index-IjKl9012.css",
            "text/css",
            "public, max-age=31536000, immutable",
        ),
        ("/", "index.html", "text/html", "no-cache"),
        (
            "/sw.js",
            "sw.js",
            "javascript",
            "no-cache, no-store, must-revalidate",
        ),
    ],
)
def test_static_assets_serve_brotli_sidecar(
    precompressed_client,
    url: str,
    rel_path: str,
    expected_ct: str,
    expected_cc: str,
):
    """Regression guard: SPAStaticFiles must serve .br sidecars for br-capable clients."""
    client, dist_dir = precompressed_client
    br_size = (dist_dir / f"{rel_path}.br").stat().st_size

    res = client.get(url, headers={"Accept-Encoding": "br, gzip"})
    assert res.status_code == 200
    assert res.headers.get("content-encoding") == "br"
    assert "accept-encoding" in res.headers.get("vary", "").lower()
    assert int(res.headers["content-length"]) == br_size
    assert expected_ct in res.headers.get("content-type", "")
    assert res.headers.get("cache-control") == expected_cc
    assert "-br\"" in res.headers.get("etag", "")
    if rel_path == "sw.js":
        assert res.headers.get("service-worker-allowed") == "/"


def test_static_assets_serve_gzip_sidecar_without_middleware_compression(
    precompressed_client, monkeypatch
):
    """Gzip clients receive the precompressed .gz sidecar without GZipMiddleware compressing."""
    client, dist_dir = precompressed_client
    gz_path = dist_dir / "assets/vendor-AbCd1234.js.gz"
    raw_bytes = (dist_dir / "assets/vendor-AbCd1234.js").read_bytes()

    calls = 0
    original_compress = GZipResponder._compress_body

    def spy_compress(self, body: bytes, more_body: bool) -> bytes:
        nonlocal calls
        calls += 1
        return original_compress(self, body, more_body)

    monkeypatch.setattr(GZipResponder, "_compress_body", spy_compress)

    res = client.get("/assets/vendor-AbCd1234.js", headers={"Accept-Encoding": "gzip"})
    assert res.status_code == 200
    assert res.headers.get("content-encoding") == "gzip"
    assert "accept-encoding" in res.headers.get("vary", "").lower()
    assert int(res.headers["content-length"]) == gz_path.stat().st_size
    assert res.content == raw_bytes  # TestClient transparently decodes gzip
    assert calls == 0


@pytest.mark.parametrize("accept_encoding", ["identity", "br;q=0, gzip;q=0"])
def test_identity_and_q0_exclusions_serve_uncompressed(
    precompressed_client, accept_encoding: str
):
    client, dist_dir = precompressed_client
    raw_path = dist_dir / "assets/index-EfGh5678.js"
    raw_bytes = raw_path.read_bytes()

    res = client.get(
        "/assets/index-EfGh5678.js",
        headers={"Accept-Encoding": accept_encoding},
    )
    assert res.status_code == 200
    assert "content-encoding" not in res.headers
    assert int(res.headers["content-length"]) == len(raw_bytes)
    assert res.content == raw_bytes
    assert "accept-encoding" in res.headers.get("vary", "").lower()


def test_q_weights_prefer_higher_weight_encoding(precompressed_client):
    client, dist_dir = precompressed_client
    gz_size = (dist_dir / "assets/index-IjKl9012.css.gz").stat().st_size

    res = client.get(
        "/assets/index-IjKl9012.css",
        headers={"Accept-Encoding": "br;q=0.5, gzip;q=0.9"},
    )
    assert res.status_code == 200
    assert res.headers.get("content-encoding") == "gzip"
    assert int(res.headers["content-length"]) == gz_size


def test_etag_differentiation_and_conditional_304(precompressed_client):
    client, _ = precompressed_client

    br_res = client.get("/assets/index-EfGh5678.js", headers={"Accept-Encoding": "br"})
    gz_res = client.get("/assets/index-EfGh5678.js", headers={"Accept-Encoding": "gzip"})
    id_res = client.get("/assets/index-EfGh5678.js", headers={"Accept-Encoding": "identity"})

    br_etag = br_res.headers["etag"]
    gz_etag = gz_res.headers["etag"]
    id_etag = id_res.headers["etag"]
    assert len({br_etag, gz_etag, id_etag}) == 3

    # Matching ETag + same encoding returns 304 Not Modified with Vary & Cache-Control.
    not_mod = client.get(
        "/assets/index-EfGh5678.js",
        headers={"Accept-Encoding": "br", "If-None-Match": br_etag},
    )
    assert not_mod.status_code == 304
    assert not_mod.headers["etag"] == br_etag
    assert "accept-encoding" in not_mod.headers.get("vary", "").lower()
    assert not_mod.headers["cache-control"] == "public, max-age=31536000, immutable"

    # Sending the Brotli ETag while requesting gzip must NOT return 304.
    mismatch = client.get(
        "/assets/index-EfGh5678.js",
        headers={"Accept-Encoding": "gzip", "If-None-Match": br_etag},
    )
    assert mismatch.status_code == 200
    assert mismatch.headers.get("content-encoding") == "gzip"
    assert mismatch.headers["etag"] == gz_etag


def test_missing_sidecar_fallback(precompressed_client):
    client, dist_dir = precompressed_client
    only_gz_size = (dist_dir / "assets/onlygz-MnOp3456.js.gz").stat().st_size
    only_gz_raw = (dist_dir / "assets/onlygz-MnOp3456.js").read_bytes()
    plain_raw = (dist_dir / "assets/plain-QrSt7890.js").read_bytes()

    # .br missing, .gz present, client accepts both -> falls back to .gz.
    res = client.get("/assets/onlygz-MnOp3456.js", headers={"Accept-Encoding": "br, gzip"})
    assert res.status_code == 200
    assert res.headers.get("content-encoding") == "gzip"
    assert int(res.headers["content-length"]) == only_gz_size

    # .br missing, client accepts ONLY br -> falls back to raw uncompressed file.
    res_br_only = client.get("/assets/onlygz-MnOp3456.js", headers={"Accept-Encoding": "br"})
    assert res_br_only.status_code == 200
    assert "content-encoding" not in res_br_only.headers
    assert res_br_only.content == only_gz_raw

    # Neither sidecar exists -> serves raw uncompressed file cleanly.
    res_plain = client.get("/assets/plain-QrSt7890.js", headers={"Accept-Encoding": "br"})
    assert res_plain.status_code == 200
    assert "content-encoding" not in res_plain.headers
    assert res_plain.content == plain_raw


@pytest.mark.parametrize("route", ["/guides", "/chat", "/hub/guides"])
def test_spa_fallback_serves_precompressed_index_html(precompressed_client, route: str):
    client, dist_dir = precompressed_client
    br_size = (dist_dir / "index.html.br").stat().st_size
    gz_size = (dist_dir / "index.html.gz").stat().st_size
    raw_bytes = (dist_dir / "index.html").read_bytes()

    res_br = client.get(route, headers={"Accept-Encoding": "br"})
    assert res_br.status_code == 200
    assert res_br.headers.get("content-encoding") == "br"
    assert res_br.headers.get("content-type") == "text/html; charset=utf-8"
    assert res_br.headers.get("cache-control") == "no-cache"
    assert "accept-encoding" in res_br.headers.get("vary", "").lower()
    assert int(res_br.headers["content-length"]) == br_size

    res_gz = client.get(route, headers={"Accept-Encoding": "gzip"})
    assert res_gz.status_code == 200
    assert res_gz.headers.get("content-encoding") == "gzip"
    assert res_gz.headers.get("content-type") == "text/html; charset=utf-8"
    assert res_gz.headers.get("cache-control") == "no-cache"
    assert int(res_gz.headers["content-length"]) == gz_size

    res_id = client.get(route, headers={"Accept-Encoding": "br;q=0, gzip;q=0"})
    assert res_id.status_code == 200
    assert "content-encoding" not in res_id.headers
    assert res_id.headers.get("content-type") == "text/html; charset=utf-8"
    assert res_id.content == raw_bytes


def test_direct_sidecar_urls_are_not_served(precompressed_client):
    client, _ = precompressed_client

    for sidecar_url in (
        "/assets/index-EfGh5678.js.br",
        "/assets/index-EfGh5678.js.gz",
        "/index.html.br",
        "/index.html.gz",
    ):
        res = client.get(sidecar_url, headers={"Accept-Encoding": "identity"})
        assert res.status_code == 404, f"Sidecar URL {sidecar_url} should not be served directly"

