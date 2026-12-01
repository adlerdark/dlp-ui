#!/bin/sh
set -e
PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
mkdir -p /config/cache /config/logs /downloads
# yt-dlp venv + config must be writable by the runtime user (for self-updates).
# Only walk the trees when ownership is wrong (first start / PUID change).
for d in /opt/venv /config; do
  if [ "$(stat -c %u:%g "$d")" != "$PUID:$PGID" ] || [ -n "$(find "$d" \( ! -uid "$PUID" -o ! -gid "$PGID" \) -print -quit)" ]; then
    chown -R "$PUID:$PGID" "$d"
  fi
done
chown "$PUID:$PGID" /downloads 2>/dev/null || true
umask "${UMASK:-002}"
# RELOAD=1: restart the server whenever a .py file under /app changes
# (for running with the source folder bind-mounted over /app).
RELOAD_ARGS=""
[ "${RELOAD:-0}" = "1" ] && RELOAD_ARGS="--reload --reload-dir /app"
exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups \
  /usr/local/bin/python -m uvicorn main:app --host 0.0.0.0 --port 8282 --no-access-log $RELOAD_ARGS
