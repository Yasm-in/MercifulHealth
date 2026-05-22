# ─────────────────────────────────────────────────────────
# Dockerfile  ·  Merciful Health CRM v3
# Multi-stage build for a lean production image (~120MB)
# ─────────────────────────────────────────────────────────

# ── Stage 1: dependency resolver ──────────────────────────
FROM python:3.12-slim AS builder

WORKDIR /build

# Install only what pip needs to resolve packages
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc libffi-dev && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --upgrade pip \
    && pip install --prefix=/install --no-cache-dir -r requirements.txt


# ── Stage 2: production image ──────────────────────────────
FROM python:3.12-slim AS production

LABEL org.opencontainers.image.title="Merciful Health CRM"
LABEL org.opencontainers.image.description="Patient lifecycle management for clinics"
LABEL org.opencontainers.image.version="3.0.0"

# Non-root user for security
RUN addgroup --system crm && adduser --system --ingroup crm crm

WORKDIR /app

# Copy installed packages from builder
COPY --from=builder /install /usr/local

# Copy application source
COPY --chown=crm:crm . .

# Create data directory for the SQLite DB
RUN mkdir -p /data && chown crm:crm /data

# Override DB path to persistent volume
ENV DB_PATH=/data/crm.db
ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

USER crm

EXPOSE 8000

# Gunicorn: 2 workers per CPU core, 30s timeout, access logging
CMD ["gunicorn", \
     "--bind", "0.0.0.0:8000", \
     "--workers", "2", \
     "--threads", "2", \
     "--timeout", "30", \
     "--access-logfile", "-", \
     "--error-logfile", "-", \
     "--log-level", "info", \
     "app:app"]
