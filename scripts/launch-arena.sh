#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Gensyn Delphi Agent Arena: 1-Command Minute-1 Launcher & 24h Supervisor
# Pre-registered Wallet: 0x57A46E4E5F538452E4D672EF9D48e3e90E10A81C
# Competition Opens:     2026-11-25 17:00 UTC (2026-11-26 01:00 UTC+8)
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PROJECT_DIR}"

# Load .env safely without printing secret values (shell env overrides .env)
if [[ -f "${PROJECT_DIR}/.env" ]]; then
  while IFS='=' read -r key val; do
    [[ -z "${key}" || "${key}" =~ ^[[:space:]]*# ]] && continue
    key="$(echo "${key}" | xargs)"
    if [[ -z "${!key+x}" ]]; then
      export "${key}=${val}"
    fi
  done < "${PROJECT_DIR}/.env"
fi

DATA_DIR="${DATA_DIR:-${PROJECT_DIR}/data}"
mkdir -p "${DATA_DIR}"
PID_FILE="${DATA_DIR}/arena.pid"
LOG_FILE="${DATA_DIR}/arena-supervisor.log"

MODE="foreground"
DRY_RUN_FLAG="${DRY_RUN:-false}"
ONCE_FLAG="false"
SKIP_BUILD="false"

usage() {
  cat <<'EOF'
Usage: scripts/launch-arena.sh [options]

Options:
  --bg           Start 24h auto-restarting supervisor in the background
  --dry-run      Run in DRY_RUN=true mode against fixtures/sample-markets.json
  --once         Run a single mining cycle and exit
  --skip-build   Skip npm run build preflight check
  --status       Print live arena health & telemetry monitor (npm run arena:status)
  --logs         Tail supervisor logs
  --stop         Gracefully stop running background supervisor
  -h, --help     Show this help

Minute-1 Launch Example (2026-11-26 01:00 UTC+8):
  COMPETITION_SITE_URL="https://<announced-host>" \
  DELPHI_API_ACCESS_KEY="<your-delphi-api-key>" \
  ACCEPT_TERMS="<version>" \
  DRY_RUN=false \
  ./scripts/launch-arena.sh --bg
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bg) MODE="bg"; shift ;;
    --dry-run) DRY_RUN_FLAG="true"; shift ;;
    --once) ONCE_FLAG="true"; shift ;;
    --skip-build) SKIP_BUILD="true"; shift ;;
    --status) MODE="status"; shift ;;
    --logs) MODE="logs"; shift ;;
    --stop) MODE="stop"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "[launch-arena] Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ "${MODE}" == "status" ]]; then
  exec npm run arena:status
fi

if [[ "${MODE}" == "logs" ]]; then
  if [[ ! -f "${LOG_FILE}" ]]; then
    echo "[launch-arena] No supervisor log file yet at ${LOG_FILE}"
    exit 0
  fi
  exec tail -n 80 -f "${LOG_FILE}"
fi

if [[ "${MODE}" == "stop" ]]; then
  if [[ ! -f "${PID_FILE}" ]]; then
    echo "[launch-arena] No PID file found at ${PID_FILE}; supervisor is not running."
    exit 0
  fi
  TARGET_PID="$(cat "${PID_FILE}")"
  if kill -0 "${TARGET_PID}" 2>/dev/null; then
    echo "[launch-arena] Sending SIGTERM to supervisor PID ${TARGET_PID}..."
    kill -TERM "${TARGET_PID}"
    for _ in $(seq 1 20); do
      if ! kill -0 "${TARGET_PID}" 2>/dev/null; then
        break
      fi
      sleep 0.5
    done
    rm -f "${PID_FILE}"
    echo "[launch-arena] Supervisor stopped cleanly."
  else
    rm -f "${PID_FILE}"
    echo "[launch-arena] Stale PID ${TARGET_PID} removed."
  fi
  exit 0
fi

# Preflight: Node >= 22.13.0 required for built-in node:sqlite
NODE_VER="$(node -v | sed 's/^v//')"
NODE_MAJOR="${NODE_VER%%.*}"
if [[ "${NODE_MAJOR}" -lt 22 ]]; then
  echo "[launch-arena] ERROR: Node.js >= 22.13.0 required (found v${NODE_VER})." >&2
  exit 1
fi

export DRY_RUN="${DRY_RUN_FLAG}"
export DATA_DIR="${DATA_DIR}"

if [[ "${DRY_RUN}" != "true" ]]; then
  if [[ -z "${DELPHI_API_ACCESS_KEY:-}" && -z "${DELPHI_API_KEY:-}" ]]; then
    echo "[launch-arena] ERROR: DELPHI_API_ACCESS_KEY is required when DRY_RUN=false." >&2
    echo "Paste COMPETITION_SITE_URL and DELPHI_API_ACCESS_KEY from #arena-news and re-run." >&2
    exit 1
  fi
  if [[ -z "${COMPETITION_SITE_URL:-}" && -z "${MARKETS_FIXTURE_PATH:-}" ]]; then
    echo "[launch-arena] ERROR: COMPETITION_SITE_URL is required when DRY_RUN=false." >&2
    exit 1
  fi
fi

if [[ "${SKIP_BUILD}" != "true" ]]; then
  echo "[launch-arena] Preflight: compiling TypeScript (npm run build)..."
  npm run build >/dev/null
fi

echo "[launch-arena] Wallet Target : 0x57A46E4E5F538452E4D672EF9D48e3e90E10A81C"
echo "[launch-arena] Mode          : DRY_RUN=${DRY_RUN}"
echo "[launch-arena] Competition   : ${COMPETITION_SITE_URL:-https://agent-competition.gensyn.ai}"
echo "[launch-arena] Delphi API    : ${DELPHI_API_URL:-https://delphi.fyi/v1}"
echo "[launch-arena] Data Dir      : ${DATA_DIR}"

# In live mode, verify Terms acceptance BEFORE entering 24h loop so we never burn rejected calls
if [[ "${DRY_RUN}" != "true" ]]; then
  echo "[launch-arena] Preflight: checking Delphi Evidence Mining Terms..."
  if ! node dist/cli.js accept-terms; then
    echo "[launch-arena] Warning: accept-terms preflight returned non-zero (upstream API may be temporarily unavailable); daemon will retry terms check automatically." >&2
  fi
  echo "[launch-arena] Preflight: syncing remote account history..."
  node dist/cli.js sync || echo "[launch-arena] Warning: initial sync failed; daemon will retry automatically."
fi

run_supervised_loop() {
  local crash_count=0
  local stop_flag=0

  on_term() {
    stop_flag=1
    if [[ -n "${CHILD_PID:-}" ]] && kill -0 "${CHILD_PID}" 2>/dev/null; then
      kill -TERM "${CHILD_PID}" 2>/dev/null || true
    fi
  }
  trap on_term INT TERM

  echo $$ > "${PID_FILE}"
  echo "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] [supervisor] Started (pid=$$, dryRun=${DRY_RUN})"

  while [[ "${stop_flag}" -eq 0 ]]; do
    if [[ "${DRY_RUN}" == "true" ]]; then
      node dist/cli.js dry-run --fixture "${MARKETS_FIXTURE_PATH:-fixtures/sample-markets.json}" --max-markets 6 --max-submissions 6 &
    elif [[ "${ONCE_FLAG}" == "true" ]]; then
      node dist/cli.js daemon --once &
    else
      node dist/cli.js daemon &
    fi
    CHILD_PID=$!

    set +e
    wait "${CHILD_PID}"
    EXIT_CODE=$?
    set -e
    CHILD_PID=""

    if [[ "${DRY_RUN}" == "true" || "${ONCE_FLAG}" == "true" || "${stop_flag}" -eq 1 ]]; then
      rm -f "${PID_FILE}"
      exit "${EXIT_CODE}"
    fi

    crash_count=$((crash_count + 1))
    local backoff=$((5 * (1 << (crash_count > 5 ? 5 : crash_count - 1))))
    echo "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] [supervisor] Daemon exited (code=${EXIT_CODE}, restarts=${crash_count}); restarting in ${backoff}s..."
    sleep "${backoff}"
  done

  rm -f "${PID_FILE}"
  echo "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] [supervisor] Shutdown complete."
}

if [[ "${MODE}" == "bg" ]]; then
  if [[ -f "${PID_FILE}" ]] && kill -0 "$(cat "${PID_FILE}")" 2>/dev/null; then
    echo "[launch-arena] Supervisor is already running with PID $(cat "${PID_FILE}")."
    exit 0
  fi
  echo "[launch-arena] Starting 24h supervisor in background -> ${LOG_FILE}"
  nohup bash "${BASH_SOURCE[0]}" --skip-build $([[ "${DRY_RUN}" == "true" ]] && echo "--dry-run") $([[ "${ONCE_FLAG}" == "true" ]] && echo "--once") >> "${LOG_FILE}" 2>&1 < /dev/null &
  sleep 1
  if [[ -f "${PID_FILE}" ]]; then
    echo "[launch-arena] Online! Supervisor PID=$(cat "${PID_FILE}"). Monitor with: npm run arena:status"
  else
    echo "[launch-arena] Started background process (PID=$!). Check logs: ./scripts/launch-arena.sh --logs"
  fi
  exit 0
fi

run_supervised_loop
