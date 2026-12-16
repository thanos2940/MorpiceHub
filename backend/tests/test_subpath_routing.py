"""Tests for subpath routing, PWA static assets, SW headers, and SPA fallback."""

import shutil

import pytest
from fastapi.testclient import TestClient

from app.config import REPO_ROOT, settings
from app.main import SPAStaticFiles, app

_REAL_BUILT_INDEX = REPO_ROOT / "frontend" / "dist" / "index.html"


@pytest.fixture(scope="module", autouse=True)
def _ensure_static_dir(tmp_path_factory: pytest.TempPathFactory):
    """Provide a temporary static directory backed by frontend/public when
    frontend/dist has not been built (e.g. backend-only CI runs)."""
    has_spa_mount = any(getattr(r, "name", None) == "spa" for r in app.router.routes)
    if (settings.static_dir / "index.html").is_file() and has_spa_mount:
        yield
        return

    tmp_dir = tmp_path_factory.mktemp("frontend_dist")
    public_dir = REPO_ROOT / "frontend" / "public"
    if public_dir.is_dir():
        shutil.copytree(public_dir, tmp_dir, dirs_exist_ok=True)
    (tmp_dir / "index.html").write_text(
        "<!doctype html><html><body><div id='root'></div></body></html>\n",
        encoding="utf-8",
    )

    prev_static_dir = settings.static_dir
    settings.static_dir = tmp_dir
    mounted = False
    if not has_spa_mount:
        app.mount("/", SPAStaticFiles(directory=tmp_dir, html=True), name="spa")
        mounted = True

    try:
        yield
    finally:
        settings.static_dir = prev_static_dir
        if mounted:
            app.router.routes[:] = [
                r for r in app.router.routes if getattr(r, "name", None) != "spa"
            ]


@pytest.fixture
def client():
    return TestClient(app)


def test_subpath_configured_hub_routes(client: TestClient, monkeypatch):
    """When public_url has /hub subpath, all /hub routes resolve correctly."""
    monkeypatch.setattr(settings, "public_url", "https://morpice.ddns.net/hub")

    # 1. Root and index
    r = client.get("/hub", follow_redirects=False)
    assert r.status_code == 200
    assert "text/html" in r.headers.get("content-type", "")
    assert r.headers.get("cache-control") == "no-cache"

    r = client.get("/hub/", follow_redirects=False)
    assert r.status_code == 200
    assert "text/html" in r.headers.get("content-type", "")
    assert r.headers.get("cache-control") == "no-cache"

    # 2. PWA files
    r = client.get("/hub/sw.js")
    assert r.status_code == 200
    assert "javascript" in r.headers.get("content-type", "")
    assert "no-cache" in r.headers.get("cache-control", "")
    assert "no-store" in r.headers.get("cache-control", "")
    assert r.headers.get("service-worker-allowed") == "/"

    r = client.get("/hub/manifest.webmanifest")
    assert r.status_code == 200
    assert r.headers.get("cache-control") == "no-cache"
    assert "manifest+json" in r.headers.get("content-type", "")
    manifest = r.json()
    assert manifest["name"] == "MorpiceHub"
    assert manifest["start_url"] == "/hub/"
    assert manifest["scope"] == "/hub/"
    assert len(manifest["icons"]) >= 4

    # Verify all manifest icons are reachable through /hub/
    for icon in manifest["icons"]:
        icon_res = client.get(icon["src"])
        assert icon_res.status_code == 200, f"Failed to fetch manifest icon: {icon['src']}"
        assert "image/" in icon_res.headers.get("content-type", "")

    r = client.get("/hub/manifest.json")
    assert r.status_code == 200
    assert r.json()["name"] == "MorpiceHub"

    r = client.get("/hub/favicon.ico")
    assert r.status_code == 200

    r = client.get("/hub/icons/apple-touch-icon.png")
    assert r.status_code == 200
    assert "image/png" in r.headers.get("content-type", "")

    # 3. API endpoints
    r = client.get("/hub/api/health")
    assert r.status_code == 200
    assert "application/json" in r.headers.get("content-type", "")
    assert r.headers.get("cache-control") == "no-store"
    assert r.json()["status"] == "ok"

    # 4. Client-side SPA routes (return index.html)
    for spa_path in ["/hub/requests", "/hub/guides", "/hub/status", "/hub/admin"]:
        r = client.get(spa_path)
        assert r.status_code == 200
        assert "text/html" in r.headers.get("content-type", "")
        assert r.headers.get("cache-control") == "no-cache"

    # 5. Nonexistent API route stays 404 JSON, NOT HTML
    r = client.get("/hub/api/unknown-endpoint")
    assert r.status_code == 404
    assert "application/json" in r.headers.get("content-type", "")
    assert r.json() == {"detail": "Not found"}

    # 6. Nonexistent static files return 404, NOT index.html (preventing SW cache corruption)
    r = client.get("/hub/assets/nonexistent-chunk.js")
    assert r.status_code == 404

    r = client.get("/hub/missing-image.png")
    assert r.status_code == 404

    # 7. Non-GET methods to unmapped routes return 404/405, NEVER index.html
    r_post = client.post("/hub/some-unknown-action")
    assert r_post.status_code in (404, 405)
    assert "text/html" not in r_post.headers.get("content-type", "")


def test_subpath_fallback_when_public_url_is_localhost(client: TestClient, monkeypatch):
    """When public_url has no path component (e.g. localhost), /hub is still normalized
    so reverse proxies or default Vite builds work out of the box."""
    monkeypatch.setattr(settings, "public_url", "http://localhost:2940")

    r = client.get("/hub/")
    assert r.status_code == 200
    assert "text/html" in r.headers.get("content-type", "")

    r = client.get("/hub/api/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"

    r = client.get("/hub/sw.js")
    assert r.status_code == 200
    assert "javascript" in r.headers.get("content-type", "")
    assert "no-store" in r.headers.get("cache-control", "")


def test_direct_root_access(client: TestClient, monkeypatch):
    """Direct root access (no /hub prefix) still works cleanly."""
    monkeypatch.setattr(settings, "public_url", "http://localhost:2940")

    r = client.get("/")
    assert r.status_code == 200
    assert "text/html" in r.headers.get("content-type", "")

    r = client.get("/sw.js")
    assert r.status_code == 200
    assert "javascript" in r.headers.get("content-type", "")
    assert r.headers.get("service-worker-allowed") == "/"

    r = client.get("/api/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"

    r = client.get("/requests")
    assert r.status_code == 200
    assert "text/html" in r.headers.get("content-type", "")

    r = client.get("/api/does-not-exist")
    assert r.status_code == 404
    assert "application/json" in r.headers.get("content-type", "")

    r = client.get("/assets/does-not-exist.js")
    assert r.status_code == 404

    r_post = client.post("/nonexistent-post-endpoint")
    assert r_post.status_code in (404, 405)
    assert "text/html" not in r_post.headers.get("content-type", "")


def test_custom_subpath_routing(client: TestClient, monkeypatch):
    """Custom subpath configured in public_url is normalized."""
    monkeypatch.setattr(settings, "public_url", "https://custom.example.com/customsub")

    r = client.get("/customsub/api/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"

    r = client.get("/customsub/")
    assert r.status_code == 200
    assert "text/html" in r.headers.get("content-type", "")


def test_pwa_bundle_discovery_in_built_index():
    """Verify that index.html contains bundle references and sw.js bundle regex matches them."""
    import re

    if not _REAL_BUILT_INDEX.is_file():
        pytest.skip("frontend/dist/index.html is not built in this environment")

    index_file = _REAL_BUILT_INDEX
    assert index_file.is_file(), "Built index.html must exist"

    content = index_file.read_text(encoding="utf-8")
    regex = re.compile(r'(?:src|href)=["\']([^"\']+/assets/[^"\']+)["\']')
    matches = regex.findall(content)

    assert len(matches) >= 2, f"Expected at least JS and CSS bundles in index.html, found: {matches}"
    assert any(m.endswith(".js") for m in matches), "Should find at least one .js bundle"
    assert any(m.endswith(".css") for m in matches), "Should find at least one .css bundle"
    for m in matches:
        assert m.startswith("/hub/assets/"), f"Bundle path {m} should be rooted under /hub/assets/"

