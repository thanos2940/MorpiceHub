"""How responses leave the building: caching, compression, and the SPA fallback.

These are the rules a deploy quietly breaks. A stale `index.html` keeps serving
last week's bundle; a cacheable `/api` response hands one user's downloads to
the next person through the proxy; a compressed SSE stream makes the assistant
look hung.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.main import SPAStaticFiles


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
