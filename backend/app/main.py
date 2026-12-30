"""FastAPI application factory.

Serves the JSON API under /api and the built React SPA at everything else.
"""

import asyncio
from email.utils import parsedate
import logging
from logging.handlers import RotatingFileHandler
from mimetypes import guess_type
import os
import re
import stat
from contextlib import asynccontextmanager
from pathlib import Path

import anyio
from fastapi import FastAPI
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import Headers
from starlette.exceptions import HTTPException
from starlette.middleware.gzip import DEFAULT_EXCLUDED_CONTENT_TYPES, GZipMiddleware
from starlette.requests import Request
from starlette.responses import Response
from starlette.staticfiles import NotModifiedResponse
from starlette.types import Receive, Scope, Send

from app import __version__
from app.agent.gemini import gemini
from app.config import REPO_ROOT, settings
from app.db import init_db
from app.errors import StructuredHTTPException, integration_error_response
from app.integrations.base import (
    IntegrationError,
    close_http_client,
    load_maintenance_state,
)
from app.push import ready_poll_loop
from app.routers import admin, auth, chat, guides, health, pulse, push, requests, status, subtitles
from app.services.live_snapshot import live_state_loop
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
    live_state_task = asyncio.create_task(live_state_loop())

    try:
        yield
    finally:
        subtitle_poller.cancel()
        ready_poller.cancel()
        throttle_task.cancel()
        housekeeping_task.cancel()
        updater_task.cancel()
        live_state_task.cancel()
        await asyncio.gather(
            subtitle_poller,
            ready_poller,
            throttle_task,
            housekeeping_task,
            updater_task,
            live_state_task,
            return_exceptions=True,
        )
        try:
            await close_http_client()
        except Exception:
            log.warning("Failed to close shared HTTP client on shutdown", exc_info=True)
        try:
            await gemini.aclose()
        except Exception:
            log.warning("Failed to close Gemini HTTP client on shutdown", exc_info=True)


_SIDECAR_ENCODINGS: tuple[tuple[str, str], ...] = (("br", ".br"), ("gzip", ".gz"))


def _parse_accept_encoding(header_value: str) -> dict[str, float]:
    """Parse an HTTP Accept-Encoding header into lowercase coding -> q-value."""
    weights: dict[str, float] = {}
    if not header_value:
        return weights
    for part in header_value.split(","):
        item = part.strip()
        if not item:
            continue
        segments = [seg.strip() for seg in item.split(";")]
        coding = segments[0].lower()
        if not coding:
            continue
        q = 1.0
        valid = True
        for param in segments[1:]:
            if not param:
                continue
            key, sep, value = param.partition("=")
            if sep and key.strip().lower() == "q":
                try:
                    parsed = float(value.strip())
                except ValueError:
                    valid = False
                    break
                if not (0.0 <= parsed <= 1.0):
                    valid = False
                    break
                q = parsed
        if not valid:
            continue
        if coding not in weights or q > weights[coding]:
            weights[coding] = q
    return weights


def _encoding_weight(weights: dict[str, float], encoding: str) -> float:
    if encoding in weights:
        return weights[encoding]
    return weights.get("*", 0.0)


def _preferred_encodings(header_value: str) -> list[str]:
    """Return acceptable sidecar encodings ordered by q-weight, preferring br over gzip."""
    weights = _parse_accept_encoding(header_value)
    candidates: list[tuple[float, int, str]] = []
    for priority, (encoding, _suffix) in enumerate(_SIDECAR_ENCODINGS):
        weight = _encoding_weight(weights, encoding)
        if weight > 0.0:
            candidates.append((-weight, priority, encoding))
    candidates.sort()
    return [encoding for _, _, encoding in candidates]


def _accepts_encoding(header_value: str, encoding: str) -> bool:
    weights = _parse_accept_encoding(header_value)
    return _encoding_weight(weights, encoding.lower()) > 0.0


def _is_not_modified(response_headers: Headers, request_headers: Headers) -> bool:
    if if_none_match := request_headers.get("if-none-match"):
        if if_none_match.strip() == "*":
            return True
        etag = response_headers.get("etag")
        if etag is not None:
            return etag in [
                tag.strip().removeprefix("W/") for tag in if_none_match.split(",")
            ]

    try:
        if_modified_since = parsedate(request_headers["if-modified-since"])
        last_modified = parsedate(response_headers["last-modified"])
        if (
            if_modified_since is not None
            and last_modified is not None
            and if_modified_since >= last_modified
        ):
            return True
    except KeyError:
        pass

    return False


def _resolve_sidecar(
    logical_path: Path,
    suffix: str,
    root_dirs: tuple[Path, ...],
) -> tuple[Path, os.stat_result] | None:
    candidate = Path(f"{logical_path}{suffix}")
    try:
        candidate_real = os.path.realpath(candidate)
    except OSError:
        return None
    if root_dirs:
        in_bounds = False
        for root in root_dirs:
            root_real = os.path.realpath(root)
            try:
                if os.path.commonpath([candidate_real, root_real]) == root_real:
                    in_bounds = True
                    break
            except ValueError:
                continue
        if not in_bounds:
            return None
    try:
        sidecar_stat = os.stat(candidate_real)
    except OSError:
        return None
    if not stat.S_ISREG(sidecar_stat.st_mode):
        return None
    return Path(candidate_real), sidecar_stat


def _build_static_file_response(
    full_path: str | os.PathLike[str],
    stat_result: os.stat_result,
    request_headers: Headers,
    *,
    media_type: str | None = None,
    extra_headers: dict[str, str] | None = None,
    root_dirs: tuple[Path, ...] = (),
    status_code: int = 200,
    check_not_modified: bool = True,
) -> Response:
    """Build a FileResponse negotiating precompressed .br/.gz sidecars."""
    logical_path = Path(full_path)
    resolved_media_type = (
        media_type or guess_type(str(logical_path))[0] or "application/octet-stream"
    )

    available_sidecars: dict[str, tuple[Path, os.stat_result]] = {}
    for encoding, suffix in _SIDECAR_ENCODINGS:
        resolved = _resolve_sidecar(logical_path, suffix, root_dirs)
        if resolved is not None:
            available_sidecars[encoding] = resolved

    chosen_encoding: str | None = None
    served_path: Path = logical_path
    served_stat: os.stat_result = stat_result
    if available_sidecars:
        for encoding in _preferred_encodings(request_headers.get("accept-encoding", "")):
            if encoding in available_sidecars:
                chosen_encoding = encoding
                served_path, served_stat = available_sidecars[encoding]
                break

    headers = dict(extra_headers) if extra_headers else {}
    if chosen_encoding is not None:
        headers["Content-Encoding"] = chosen_encoding

    response = FileResponse(
        served_path,
        status_code=status_code,
        headers=headers,
        media_type=resolved_media_type,
        stat_result=served_stat,
    )
    if available_sidecars:
        response.headers.add_vary_header("Accept-Encoding")
    if chosen_encoding is not None and "etag" in response.headers:
        etag = response.headers["etag"]
        if etag.endswith('"'):
            response.headers["etag"] = f'{etag[:-1]}-{chosen_encoding}"'
        else:
            response.headers["etag"] = f"{etag}-{chosen_encoding}"

    if check_not_modified and _is_not_modified(response.headers, request_headers):
        return NotModifiedResponse(response.headers)
    return response


class NegotiatingGZipMiddleware(GZipMiddleware):
    """GZipMiddleware that respects RFC 9110 q=0 exclusions in Accept-Encoding."""

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":  # pragma: no cover
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        if not _accepts_encoding(headers.get("Accept-Encoding", ""), "gzip"):
            await self.app(scope, receive, send)
            return
        await super().__call__(scope, receive, send)


class SPAStaticFiles(StaticFiles):
    """Serve the built SPA with cache headers that match how Vite names files
    and build-time precompressed Brotli/gzip sidecar negotiation.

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

    _SIDECAR_SUFFIXES = (".br", ".gz")

    @classmethod
    def _cache_headers_for(cls, name: str) -> dict[str, str]:
        if name == "sw.js":
            return {
                "Cache-Control": "no-cache, no-store, must-revalidate",
                "Service-Worker-Allowed": "/",
            }
        if not name or name.endswith(".html") or name in cls._ALWAYS_REVALIDATE:
            return {"Cache-Control": "no-cache"}
        if cls._HASHED.search(name):
            return {"Cache-Control": "public, max-age=31536000, immutable"}
        # Icons and the like: stable enough to keep for a day, not so
        # stable that a replacement should take a year to show up.
        return {"Cache-Control": "public, max-age=86400"}

    async def get_response(self, path: str, scope: Scope):
        # Do not expose generated .br/.gz sidecars directly when the logical
        # asset exists alongside them.
        if path.lower().endswith(self._SIDECAR_SUFFIXES):
            base_path = path[:-3]
            _, base_stat = await anyio.to_thread.run_sync(self.lookup_path, base_path)
            if base_stat is not None and stat.S_ISREG(base_stat.st_mode):
                raise HTTPException(status_code=404)
        return await super().get_response(path, scope)

    def file_response(
        self,
        full_path: str | os.PathLike[str],
        stat_result: os.stat_result,
        scope: Scope,
        status_code: int = 200,
    ) -> Response:
        request_headers = Headers(scope=scope)
        logical_name = Path(full_path).name
        extra_headers = self._cache_headers_for(logical_name) if status_code == 200 else None
        root_dirs = tuple(Path(d) for d in self.all_directories)
        return _build_static_file_response(
            full_path,
            stat_result,
            request_headers,
            extra_headers=extra_headers,
            root_dirs=root_dirs,
            status_code=status_code,
        )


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
    NegotiatingGZipMiddleware,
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
app.include_router(pulse.router, prefix="/api")
app.include_router(auth.router, prefix="/api/auth")
app.include_router(status.router, prefix="/api/status")
app.include_router(requests.router, prefix="/api")
app.include_router(subtitles.router, prefix="/api")
app.include_router(guides.router, prefix="/api/guides")
app.include_router(chat.router, prefix="/api/chat")
app.include_router(admin.router, prefix="/api/admin")
app.include_router(push.router, prefix="/api")


@app.exception_handler(IntegrationError)
async def integration_error_handler(request: Request, exc: IntegrationError) -> JSONResponse:
    """Map unhandled upstream IntegrationError to HTTP 503 (maintenance/open breaker) or HTTP 502."""
    return integration_error_response(
        exc,
        fallback_error_code="upstream_unavailable",
        fallback_detail=f"Upstream service unavailable: {exc.public_message}",
        maintenance_detail=f"Service in maintenance mode: {exc.public_message}",
        breaker_detail=f"Upstream service temporarily unavailable: {exc.public_message}",
        logger=log,
        log_context=f"Upstream integration error on {request.method} {request.url.path}",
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
    try:
        index_stat = index.stat()
    except OSError:
        index_stat = None
    if index_stat is not None and stat.S_ISREG(index_stat.st_mode):
        # Same reasoning as SPAStaticFiles: this file is the deploy pointer.
        return _build_static_file_response(
            index,
            index_stat,
            request.headers,
            media_type="text/html; charset=utf-8",
            extra_headers={"Cache-Control": "no-cache"},
            root_dirs=(settings.static_dir,),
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
