"""FastAPI application factory.

Serves the JSON API under /api and the built React SPA at everything else.
"""

import asyncio
import logging
from logging.handlers import RotatingFileHandler
import re
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.gzip import DEFAULT_EXCLUDED_CONTENT_TYPES, GZipMiddleware
from starlette.requests import Request
from starlette.types import Scope

from app import __version__
from app.config import REPO_ROOT, settings
from app.db import init_db
from app.errors import StructuredHTTPException
from app.integrations.base import (
    IntegrationError,
    ServiceMaintenanceError,
    close_http_client,
    load_maintenance_state,
)
from app.push import ready_poll_loop
from app.routers import admin, auth, chat, guides, health, push, requests, status, subtitles
from app.subtitles import poll_loop as subtitle_poll_loop
from app.updater import auto_update_loop
from app.watchdog import housekeeping_loop, throttle_loop

_LOG_FORMAT = "%(asctime)s %(levelname)-8s %(name)s: %(message)s"
_log_handlers: list[logging.Handler] = [logging.StreamHandler()]
try:
    _log_dir = REPO_ROOT / "logs"
    _log_dir.mkdir(parents=True, exist_ok=True)
    _log_handlers.append(
        RotatingFileHandler(
            _log_dir / "server.log",
            maxBytes=5 * 1024 * 1024,
            backupCount=3,
            encoding="utf-8",
        )
    )
except OSError:
    pass

logging.basicConfig(
    level=logging.INFO,
    format=_LOG_FORMAT,
    handlers=_log_handlers,
)
if settings.debug:
    logging.getLogger("app").setLevel(logging.DEBUG)

for noisy in ("httpcore", "httpx", "sqlalchemy.engine", "urllib3"):
    logging.getLogger(noisy).setLevel(logging.WARNING)

log = logging.getLogger(__name__)

INSECURE_SECRETS = {"", "change-me", "insecure-development-secret"}


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    load_maintenance_state()
    configured = [name for name, ok in settings.integration_status().items() if ok]
    log.info("%s %s starting — integrations: %s", settings.app_name, __version__,
             ", ".join(configured) or "none configured")

    # Worth shouting about: this key signs every session cookie and encrypts
    # every stored Plex token. Left at its default, anyone who knows the
    # default can mint a session for any user on this hub.
    if not settings.debug and settings.session_secret.strip() in INSECURE_SECRETS:
        log.error(
            "SESSION_SECRET is still the default value. Generate one with "
            '`python -c "import secrets; print(secrets.token_urlsafe(48))"` '
            "and set it in .env, then restart."
        )

    # Watches subtitle requests until they finish and refreshes Plex as each
    # episode's subtitle lands. Idle (one sleep per interval) without Omnisub.
    subtitle_poller = asyncio.create_task(subtitle_poll_loop())
    # Pushes "it's on the server" when a requested title lands. Idle until
    # someone has turned notifications on.
    ready_poller = asyncio.create_task(ready_poll_loop())
    throttle_task = asyncio.create_task(throttle_loop())
    housekeeping_task = asyncio.create_task(housekeeping_loop())
    updater_task = asyncio.create_task(auto_update_loop())

    yield
    subtitle_poller.cancel()
    ready_poller.cancel()
    throttle_task.cancel()
    housekeeping_task.cancel()
    updater_task.cancel()
    await close_http_client()


class SPAStaticFiles(StaticFiles):
    """Serve the built SPA with cache headers that match how Vite names files.

    Vite puts a content hash in every bundled asset's filename, so those can be
    cached permanently — the name changes whenever the bytes do. Everything
    unhashed (index.html, the service worker, the manifest, icons) must keep
    revalidating, or a deploy would go on serving the previous build to anyone
    who had visited before.
    """

    #: `index-DCcaelrD.js`, `logo-a1b2c3d4.png` — a dash, a hash, an extension.
    _HASHED = re.compile(r"-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$", re.IGNORECASE)

    #: Files the browser must re-check every time, because their name never
    #: changes but their content does with every deploy.
    _ALWAYS_REVALIDATE = ("index.html", "sw.js", "manifest.webmanifest", "manifest.json")

    async def get_response(self, path: str, scope: Scope):
        response = await super().get_response(path, scope)
        if response.status_code != 200:
            return response

        # Read the name off the file actually served, not off the request path:
        # a request for "/" arrives here as "." and resolves to index.html, and
        # naming it after the request would cache the deploy pointer for a day.
        served = getattr(response, "path", None)
        name = Path(served).name if served else path.rsplit("/", 1)[-1]

        if name == "sw.js":
            response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
            response.headers["Service-Worker-Allowed"] = "/"
        elif not name or name.endswith(".html") or name in self._ALWAYS_REVALIDATE:
            response.headers["Cache-Control"] = "no-cache"
        elif self._HASHED.search(name):
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        else:
            # Icons and the like: stable enough to keep for a day, not so
            # stable that a replacement should take a year to show up.
            response.headers["Cache-Control"] = "public, max-age=86400"
        return response


app = FastAPI(
    title=settings.app_name,
    version=__version__,
    lifespan=lifespan,
    docs_url="/api/docs" if settings.debug else None,
    redoc_url=None,
    openapi_url="/api/openapi.json" if settings.debug else None,
)

# Download lists, request lists and guide bodies are all repetitive JSON, and
# the audience is mostly on phones. `text/event-stream` is excluded because the
# chat stream is meant to arrive a token at a time, and some reverse proxies
# hold on to compressed streaming bodies.
app.add_middleware(
    GZipMiddleware,
    minimum_size=800,
    exclude_content_types=(*DEFAULT_EXCLUDED_CONTENT_TYPES, "text/event-stream"),
)


@app.middleware("http")
async def normalize_subpath(request: Request, call_next):
    """Support deployments under a subpath like /hub whether the reverse proxy
    strips the prefix or forwards it intact."""
    prefixes = ["/hub"]
    if settings.url_prefix and settings.url_prefix not in prefixes:
        prefixes.insert(0, settings.url_prefix)

    path = request.scope.get("path", "")
    for prefix in prefixes:
        if path == prefix or path == f"{prefix}/":
            request.scope["path"] = "/"
            if "raw_path" in request.scope:
                request.scope["raw_path"] = b"/"
            break
        elif path.startswith(f"{prefix}/"):
            stripped = path[len(prefix):]
            request.scope["path"] = stripped
            if "raw_path" in request.scope:
                request.scope["raw_path"] = stripped.encode("ascii", "replace")
            break
    return await call_next(request)


@app.middleware("http")
async def no_store_api_responses(request: Request, call_next):
    """Keep per-user API responses out of every cache between here and the phone.

    Almost everything under /api is scoped to the caller — their downloads,
    their requests, their sessions. A reverse proxy that cached one of those
    would hand it to whoever asked next.
    """
    response = await call_next(request)
    path = request.scope.get("path", request.url.path)
    if path.startswith("/api"):
        response.headers.setdefault("Cache-Control", "no-store")
    return response


app.include_router(health.router, prefix="/api")
app.include_router(auth.router, prefix="/api/auth")
app.include_router(status.router, prefix="/api/status")
app.include_router(requests.router, prefix="/api")
app.include_router(subtitles.router, prefix="/api")
app.include_router(guides.router, prefix="/api/guides")
app.include_router(chat.router, prefix="/api/chat")
app.include_router(admin.router, prefix="/api/admin")
app.include_router(push.router, prefix="/api")


@app.exception_handler(IntegrationError)
async def integration_error_handler(request: Request, exc: IntegrationError):
    """Map unhandled upstream IntegrationError to HTTP 503 (maintenance) or HTTP 502."""
    if isinstance(exc, ServiceMaintenanceError):
        log.info(
            "Integration in maintenance mode on %s %s: %s",
            request.method,
            request.url.path,
            exc,
        )
        return JSONResponse(
            {"detail": f"Service in maintenance mode: {exc.public_message}"},
            status_code=503,
        )
    log.warning("Upstream integration error on %s %s: %s", request.method, request.url.path, exc)
    return JSONResponse(
        {"detail": f"Upstream service unavailable: {exc.public_message}"},
        status_code=502,
    )


@app.exception_handler(StructuredHTTPException)
async def structured_http_exception_handler(
    _request: Request, exc: StructuredHTTPException
) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": exc.detail, "error_code": exc.error_code},
        headers=exc.headers,
    )


@app.exception_handler(404)
async def spa_fallback(request: Request, exc):
    """Unknown /api paths stay 404 JSON; everything else hands back index.html
    so React Router owns client-side routes on a hard refresh."""
    if isinstance(exc, StructuredHTTPException):
        return await structured_http_exception_handler(request, exc)

    path = request.scope.get("path", request.url.path)
    prefixes = ["/hub"]
    if settings.url_prefix and settings.url_prefix not in prefixes:
        prefixes.insert(0, settings.url_prefix)
    for prefix in prefixes:
        if path == prefix:
            path = "/"
            break
        elif path.startswith(f"{prefix}/"):
            path = path[len(prefix):]
            break

    # If it's a non-GET/HEAD method, an API request, an asset bundle request,
    # or a file with an extension, return 404 Not Found rather than HTML.
    if (
        request.method not in ("GET", "HEAD")
        or path.startswith("/api")
        or path.startswith("/assets/")
        or re.search(r"\.[a-zA-Z0-9]+$", path)
    ):
        if isinstance(exc, StructuredHTTPException):
            return JSONResponse(
                status_code=exc.status_code,
                content={"detail": exc.detail, "error_code": exc.error_code},
                headers=exc.headers,
            )
        return JSONResponse({"detail": "Not found"}, status_code=404)

    index = settings.static_dir / "index.html"
    if index.is_file():
        # Same reasoning as SPAStaticFiles: this file is the deploy pointer.
        return FileResponse(
            index,
            media_type="text/html; charset=utf-8",
            headers={"Cache-Control": "no-cache"},
        )
    return JSONResponse(
        {"detail": "Frontend not built. Run `npm run build` in ./frontend."},
        status_code=404,
    )


if settings.static_dir.is_dir():
    app.mount("/", SPAStaticFiles(directory=settings.static_dir, html=True), name="spa")
else:  # pragma: no cover - development convenience
    log.warning("Static dir %s missing; serving API only", settings.static_dir)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app.main:app", host=settings.host, port=settings.port, reload=settings.debug)
