# syntax=docker/dockerfile:1
FROM denoland/deno:bin AS deno

FROM python:3.12-slim-bookworm

ENV PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    CONFIG_DIR=/config \
    DOWNLOAD_DIR=/downloads \
    YTDLP_VENV=/opt/venv \
    HOME=/config \
    XDG_CACHE_HOME=/config/cache \
    DENO_DIR=/config/cache/deno \
    PATH=/opt/venv/bin:$PATH

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl xz-utils tini \
 && rm -rf /var/lib/apt/lists/*

# ffmpeg/ffprobe: yt-dlp's own patched static builds (recommended by yt-dlp)
RUN set -eux; \
    case "$(dpkg --print-architecture)" in \
      amd64) f=linux64 ;; arm64) f=linuxarm64 ;; *) echo "unsupported arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-${f}-gpl.tar.xz" -o /tmp/ff.tar.xz; \
    mkdir /tmp/ff && tar -xJf /tmp/ff.tar.xz -C /tmp/ff --strip-components=1; \
    install -m755 /tmp/ff/bin/ffmpeg /tmp/ff/bin/ffprobe /usr/local/bin/; \
    rm -rf /tmp/ff /tmp/ff.tar.xz; \
    ffmpeg -hide_banner -version | head -1

# Deno: JavaScript runtime yt-dlp needs for YouTube signature/challenge solving
COPY --from=deno /deno /usr/local/bin/deno

# Web app deps (fixed, system python)
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir -r /tmp/requirements.txt

# yt-dlp lives in its own venv so it can be self-updated at runtime
RUN python -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir -U pip "yt-dlp[default]" \
 && /opt/venv/bin/yt-dlp --version

COPY app /app
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

WORKDIR /app
EXPOSE 8282
VOLUME ["/config", "/downloads"]
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s CMD curl -fsS http://127.0.0.1:8282/healthz || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]
