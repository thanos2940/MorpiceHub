# ---- Stage 1: build the React SPA -----------------------------------------
FROM node:20-alpine AS frontend

WORKDIR /build

# Copy manifests first so npm layers cache independently of source changes.
COPY frontend/package.json frontend/package-lock.json ./
# `ci` rather than `install`: it installs exactly what the lockfile pins and
# fails if the two have drifted, so an image cannot quietly ship a different
# dependency tree than the one that was tested.
RUN npm ci

COPY frontend/ ./
RUN npm run build


# ---- Stage 2: python runtime serving API + built SPA -----------------------
FROM python:3.12-slim AS runtime

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

# Dependencies are installed in their own layer, before any application code
# is copied, so editing a handler does not re-download and rebuild the whole
# dependency tree on every image build.
#
# setuptools resolves `packages.find` at build time and fails if ./app is
# missing, so a placeholder package stands in for the real one here. The
# second install then adds only the app itself (`--no-deps`, since everything
# it needs is already in the layer above).
COPY backend/pyproject.toml ./
RUN mkdir -p app && touch app/__init__.py && pip install --no-cache-dir .

COPY backend/app ./app
RUN pip install --no-cache-dir --no-deps .

COPY content ./content
COPY --from=frontend /build/dist ./static

# SQLite lives here; mount a volume so it survives container replacement.
RUN mkdir -p /data
VOLUME ["/data"]

EXPOSE 2940

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:2940/api/health', timeout=4).status==200 else 1)"

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "2940", "--proxy-headers", "--forwarded-allow-ips", "*"]
