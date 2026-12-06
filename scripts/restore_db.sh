#!/usr/bin/env bash
set -euo pipefail

# Manual & point-in-time SQLite restore helper using Litestream + Cloudflare R2.
# Usage:
#   ./scripts/restore_db.sh --list
#   ./scripts/restore_db.sh [--timestamp 2026-12-06T12:00:00Z] [--output /tmp/test.db] [--env-file backend/.env]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

LIST_ONLY=0
TIMESTAMP=""
OUTPUT_PATH=""
ENV_FILE="${REPO_ROOT}/backend/.env"

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Options:
  --list                  List available snapshots/generations in Cloudflare R2
  --timestamp <ISO8601>   Point-in-time restore target (e.g. 2026-12-06T12:00:00Z)
  --output <path>         Non-destructive restore to <path> (does not stop services or touch live DB)
  --env-file <path>       Path to .env file (default: ${REPO_ROOT}/backend/.env)
  -h, --help              Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --list)
      LIST_ONLY=1
      shift
      ;;
    --timestamp)
      TIMESTAMP="${2:-}"
      [[ -n "$TIMESTAMP" ]] || { echo "ERROR: --timestamp requires a value" >&2; exit 1; }
      shift 2
      ;;
    --output)
      OUTPUT_PATH="${2:-}"
      [[ -n "$OUTPUT_PATH" ]] || { echo "ERROR: --output requires a path" >&2; exit 1; }
      shift 2
      ;;
    --env-file)
      ENV_FILE="${2:-}"
      [[ -n "$ENV_FILE" ]] || { echo "ERROR: --env-file requires a path" >&2; exit 1; }
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

APP_ENV="${APP_ENV:-prod}"
LITESTREAM_DB_PATH="${STORAGE_DIR:-${REPO_ROOT}/storage}/plan_vault.db"
LITESTREAM_R2_BUCKET="${LITESTREAM_R2_BUCKET:-${R2_BUCKET:-${S3_BUCKET:-}}}"
LITESTREAM_R2_PATH="${LITESTREAM_R2_PATH:-db/${APP_ENV}/plan_vault.db}"
LITESTREAM_R2_REGION="${R2_REGION:-${S3_REGION:-auto}}"
LITESTREAM_R2_ENDPOINT="${R2_ENDPOINT_URL:-${S3_ENDPOINT_URL:-${R2_ACCOUNT_ID:+https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com}}}"
R2_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID:-${S3_ACCESS_KEY_ID:-}}"
R2_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY:-${S3_SECRET_ACCESS_KEY:-}}"

if [[ -z "$LITESTREAM_R2_BUCKET" || -z "$LITESTREAM_R2_ENDPOINT" || -z "$R2_ACCESS_KEY_ID" || -z "$R2_SECRET_ACCESS_KEY" ]]; then
  echo "ERROR: Missing R2 configuration (bucket/endpoint/keys). Pass --env-file or export R2_* variables." >&2
  exit 1
fi

export LITESTREAM_DB_PATH
export LITESTREAM_R2_BUCKET
export LITESTREAM_R2_PATH
export LITESTREAM_R2_REGION
export LITESTREAM_R2_ENDPOINT
export R2_ACCESS_KEY_ID
export R2_SECRET_ACCESS_KEY

LITESTREAM_BIN="${LITESTREAM_BIN:-$(command -v litestream 2>/dev/null || echo /usr/local/bin/litestream)}"
if [[ ! -x "$LITESTREAM_BIN" ]]; then
  echo "ERROR: litestream binary not found at $LITESTREAM_BIN" >&2
  exit 1
fi

CONFIG="${LITESTREAM_CONFIG:-${REPO_ROOT}/deploy/litestream/litestream.yml}"
if [[ ! -f "$CONFIG" ]]; then
  echo "ERROR: Litestream config not found at $CONFIG" >&2
  exit 1
fi

if [[ "$LIST_ONLY" -eq 1 ]]; then
  exec "$LITESTREAM_BIN" snapshots -config "$CONFIG" "$LITESTREAM_DB_PATH"
fi

RESTORE_ARGS=(-config "$CONFIG")
if [[ -n "$TIMESTAMP" ]]; then
  RESTORE_ARGS+=(-timestamp "$TIMESTAMP")
fi

if [[ -n "$OUTPUT_PATH" ]]; then
  mkdir -p "$(dirname "$OUTPUT_PATH")"
  rm -f "$OUTPUT_PATH" "${OUTPUT_PATH}-wal" "${OUTPUT_PATH}-shm"
  "$LITESTREAM_BIN" restore -o "$OUTPUT_PATH" "${RESTORE_ARGS[@]}" "$LITESTREAM_DB_PATH"
  echo "Dry-run restore complete: $OUTPUT_PATH"
  exit 0
fi

WAS_PLANVAULT_ACTIVE=0
WAS_LITESTREAM_ACTIVE=0
if command -v systemctl >/dev/null 2>&1; then
  if systemctl is-active --quiet planvault 2>/dev/null; then
    WAS_PLANVAULT_ACTIVE=1
    echo "Stopping planvault service..."
    systemctl stop planvault
  fi
  if systemctl is-active --quiet litestream 2>/dev/null; then
    WAS_LITESTREAM_ACTIVE=1
    echo "Stopping litestream service..."
    systemctl stop litestream
  fi
fi

mkdir -p "$(dirname "$LITESTREAM_DB_PATH")"
if [[ -f "$LITESTREAM_DB_PATH" || -f "${LITESTREAM_DB_PATH}-wal" || -f "${LITESTREAM_DB_PATH}-shm" ]]; then
  BACKUP_TS="$(date -u +%Y%m%dT%H%M%SZ)"
  BACKUP_BASE="${LITESTREAM_DB_PATH}.pre-restore.${BACKUP_TS}"
  echo "Backing up existing DB to ${BACKUP_BASE}..."
  [[ -f "$LITESTREAM_DB_PATH" ]] && mv "$LITESTREAM_DB_PATH" "$BACKUP_BASE"
  [[ -f "${LITESTREAM_DB_PATH}-wal" ]] && mv "${LITESTREAM_DB_PATH}-wal" "${BACKUP_BASE}-wal"
  [[ -f "${LITESTREAM_DB_PATH}-shm" ]] && mv "${LITESTREAM_DB_PATH}-shm" "${BACKUP_BASE}-shm"
fi

"$LITESTREAM_BIN" restore -o "$LITESTREAM_DB_PATH" "${RESTORE_ARGS[@]}" "$LITESTREAM_DB_PATH"

if [[ "$EUID" -eq 0 ]] && id -u planvault >/dev/null 2>&1; then
  chown planvault:www-data "$LITESTREAM_DB_PATH"
  chmod 664 "$LITESTREAM_DB_PATH"
fi

if command -v systemctl >/dev/null 2>&1; then
  if [[ "$WAS_LITESTREAM_ACTIVE" -eq 1 ]]; then
    echo "Starting litestream service..."
    systemctl start litestream
  fi
  if [[ "$WAS_PLANVAULT_ACTIVE" -eq 1 ]]; then
    echo "Starting planvault service..."
    systemctl start planvault
  fi
fi

echo "Live DB restore complete: $LITESTREAM_DB_PATH"
