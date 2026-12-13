#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
STUDIO_DIR="$REPO_ROOT/apps/studio"

PORT="${CTS_PORT:-15173}"
HOST="127.0.0.1"
URL="http://${HOST}:${PORT}/"
RUN_DIR="/tmp/compose-tutor-studio-launcher"
LOG_FILE="$RUN_DIR/studio.log"
LAUNCHER_LOG="$RUN_DIR/launcher.log"
PID_FILE="$RUN_DIR/studio.pid"
LOCK_FILE="$RUN_DIR/launcher.lock"

SERVER_ONLY=0
if [ "${1:-}" = "--server-only" ]; then
  SERVER_ONLY=1
fi

mkdir -p "$RUN_DIR"
printf '[%s] launch-studio.sh start (port=%s server_only=%s)\n' "$(date -Is)" "$PORT" "$SERVER_ONLY" >> "$LAUNCHER_LOG"

log_error() {
  local message="$1"
  printf '[%s] ERROR: %s\n' "$(date -Is)" "$message" >> "$LAUNCHER_LOG"
  printf '%s\n' "$message" >&2
}

is_studio_up() {
  local body
  body="$(curl --noproxy '*' -fsS --max-time 2 "$URL" 2>/dev/null || true)"
  [[ "$body" == *"Compose Tutor Studio"* ]]
}

open_app() {
  if [ "$SERVER_ONLY" = "1" ] || [ "${CTS_NO_BROWSER:-0}" = "1" ]; then
    return 0
  fi

  local edge_bin=""
  for candidate in \
    "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" \
    "/mnt/c/Program Files/Microsoft/Edge/Application/msedge.exe"; do
    if [ -x "$candidate" ]; then
      edge_bin="$candidate"
      break
    fi
  done

  if [ -n "$edge_bin" ]; then
    setsid nohup "$edge_bin" --app="$URL" >/dev/null 2>&1 < /dev/null &
    return 0
  fi

  if command -v cmd.exe >/dev/null 2>&1; then
    cmd.exe /c start "" "$URL" < /dev/null >/dev/null 2>&1 || true
    return 0
  fi

  if command -v xdg-open >/dev/null 2>&1; then
    setsid nohup xdg-open "$URL" >/dev/null 2>&1 < /dev/null &
  fi
}

ensure_node() {
  if command -v node >/dev/null 2>&1; then
    return 0
  fi
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [ -s "$NVM_DIR/nvm.sh" ]; then
    # shellcheck disable=SC1091
    . "$NVM_DIR/nvm.sh"
  fi
  if ! command -v node >/dev/null 2>&1; then
    log_error "Node.js not found. Install Node.js in WSL."
    exit 1
  fi
}

exec 9>"$LOCK_FILE"
if ! flock -w 15 9; then
  log_error "Launcher lock timed out."
  exit 1
fi

if ! is_studio_up; then
  ensure_node

  VITE_BIN="$STUDIO_DIR/node_modules/.bin/vite"
  if [ ! -x "$VITE_BIN" ]; then
    log_error "Vite binary not found at $VITE_BIN. Run pnpm install."
    exit 1
  fi

  (
    cd "$STUDIO_DIR"
    CTS_NO_WATCH=1 setsid nohup "$VITE_BIN" --host "$HOST" --port "$PORT" --strictPort \
      >>"$LOG_FILE" 2>&1 < /dev/null 9>&- &
    printf '%s\n' "$!" > "$PID_FILE"
  )

  deadline=$((SECONDS + 30))
  until is_studio_up; do
    if [ -f "$PID_FILE" ]; then
      server_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
      if [ -n "$server_pid" ] && ! kill -0 "$server_pid" 2>/dev/null; then
        log_error "Vite server exited during startup. See $LOG_FILE"
        exit 1
      fi
    fi
    if (( SECONDS >= deadline )); then
      log_error "Timed out waiting for Compose Tutor Studio at $URL. See $LOG_FILE"
      exit 1
    fi
    sleep 0.5
  done
  printf '[%s] Vite server ready at %s\n' "$(date -Is)" "$URL" >> "$LAUNCHER_LOG"
else
  printf '[%s] Reusing running server at %s\n' "$(date -Is)" "$URL" >> "$LAUNCHER_LOG"
fi

exec 9>&-
open_app
printf '[%s] launch-studio.sh done\n' "$(date -Is)" >> "$LAUNCHER_LOG"
