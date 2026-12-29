# Build with the repository root as the context. Trixie provides FFmpeg 7's
# seekable fd: protocol; using pipe: as input breaks some local containers.
FROM python:3.12-slim-trixie@sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76

ARG CENSORSHIP_INSTALL_ASR=0

ENV PYTHONPATH=/app \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    OPENBLAS_NUM_THREADS=1 \
    OMP_NUM_THREADS=1 \
    PATH=/opt/censorship-venv/bin:$PATH

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg libgomp1 \
    && rm -rf /var/lib/apt/lists/*

COPY services/censorship-analyzer/requirements.lock services/censorship-analyzer/requirements-asr.lock /tmp/censorship-deps/
RUN python -m venv /opt/censorship-venv \
    && case "$CENSORSHIP_INSTALL_ASR" in \
        0) lock=requirements.lock ;; \
        1) lock=requirements-asr.lock ;; \
        *) exit 2 ;; \
    esac \
    && /opt/censorship-venv/bin/python -m pip install --no-cache-dir --only-binary=:all: --require-hashes -r "/tmp/censorship-deps/$lock" \
    && /opt/censorship-venv/bin/python -m pip uninstall -y pip \
    && rm -r /tmp/censorship-deps

WORKDIR /app
COPY services/common/*.py /app/services/common/
COPY services/censorship-analyzer/*.py services/censorship-analyzer/models.lock.json /app/services/censorship-analyzer/

# No Whisper weights or media are fetched at build or startup. Fail the build if the
# distribution FFmpeg lacks the local descriptor protocol or preview encoder.
RUN python -c 'import subprocess as s; protocols = s.check_output(["ffmpeg", "-hide_banner", "-protocols"], text=True); assert "fd" in protocols.split(); encoders = s.check_output(["ffmpeg", "-hide_banner", "-encoders"], text=True); assert "libmp3lame" in encoders.split()'

RUN groupadd --gid 1000 analyzer \
    && useradd --uid 1000 --gid 1000 --no-create-home --shell /usr/sbin/nologin analyzer
USER 1000:1000

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=2).close()"]
CMD ["python", "/app/services/censorship-analyzer"]
