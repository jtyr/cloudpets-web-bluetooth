# syntax=docker/dockerfile:1

# Multi-platform: docker buildx build --platform linux/amd64,linux/arm64 .
# Each stage builds natively for the target platform (no cross-compiling).

# ---- build stage: compile the G.722.1 library + the cp_g7221 tool ----
FROM debian:trixie-slim@sha256:353279db7fe205451ab3aaf24621c31ce51c344b72fc8a1e9e8003dc03833747 AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
        autotools-dev ca-certificates gcc git libc6-dev make \
    && rm -rf /var/lib/apt/lists/*

# G.722.1 codec (Steve Underwood / spandsp), pinned for reproducibility.
ARG G7221_REPO=https://github.com/timando/g722_1
ARG G7221_COMMIT=051e4aab8ba7e2179be61ad63ff279ed16fa7176

WORKDIR /build
RUN git clone --quiet "$G7221_REPO" g722_1 \
    && git -C g722_1 checkout --quiet "$G7221_COMMIT"

# The library ships an old config/config.guess and config.sub that predate
# aarch64, so refresh them from autotools-dev before configuring. A fresh clone
# has random timestamps, so tell make not to regenerate the autotools files.
WORKDIR /build/g722_1
RUN cp /usr/share/misc/config.guess /usr/share/misc/config.sub config/ \
    && ./configure --disable-shared >/dev/null \
    && make ACLOCAL=true AUTOCONF=true AUTOMAKE=true AUTOHEADER=true >/dev/null

WORKDIR /build
COPY scripts/cp_g7221.c ./cp_g7221.c
RUN gcc -O2 -I g722_1/src cp_g7221.c g722_1/src/.libs/libg722_1.a -lm -o cp_g7221

# ---- runtime stage ----
FROM debian:trixie-slim@sha256:353279db7fe205451ab3aaf24621c31ce51c344b72fc8a1e9e8003dc03833747

LABEL org.opencontainers.image.description="Record and upload audio messages to CloudPets toys from a phone browser over Web Bluetooth" \
      org.opencontainers.image.licenses="MIT"

# openssl is only used when CP_TLS=1 (self-signed cert generation).
RUN apt-get update && apt-get install -y --no-install-recommends \
        ffmpeg openssl python3 \
    && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 10001 teddy

WORKDIR /app
COPY --from=builder /build/cp_g7221 /app/bin/cp_g7221
COPY scripts/serve.py /app/serve.py
COPY web /app/web

RUN mkdir -p /app/certs /app/data && chown teddy:teddy /app/certs /app/data

USER 10001

ENV PYTHONUNBUFFERED=1 \
    CP_PORT=8080 \
    CP_WEB_DIR=/app/web \
    CP_DATA_DIR=/app/data \
    CP_ENC=/app/bin/cp_g7221 \
    CP_TLS=1 \
    CP_CERT_DIR=/app/certs \
    CP_CERT_SAN=DNS:localhost \
    CP_MAX_SEC=40 \
    CP_MAX_UPLOAD=20

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
    CMD ["python3", "-c", "import os,ssl,urllib.request as u; s='https' if os.environ.get('CP_TLS','1').lower() not in ('0','false','no','off') else 'http'; u.urlopen(s+'://127.0.0.1:'+os.environ['CP_PORT']+'/healthz', timeout=4, context=ssl._create_unverified_context())"]

CMD ["python3", "/app/serve.py"]
