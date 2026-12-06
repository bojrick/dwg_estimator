#!/usr/bin/env bash
set -euo pipefail

# Wrapper for systemd litestream.service (restore-if-missing / replicate).
# Safely exits 0 without touching R2 in local dev, Postgres mode, or when R2 is unconfigured.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

SUBCMD="${1:-}"
if [[ "$SUBCMD" != "restore-if-missing" && "$SUBCMD" != "replicate" ]]; then
  echo "Usage: $0 <restore-if-missing|replicate>" >&2
  exit 1
fi

APP_ENV="${APP_ENV:-prod}"
if [[ "$APP_ENV" == "dev" && "${LITESTREAM_ENABLE_IN_DEV:-false}" != "true" ]]; then
  echo "Litestream skipped: APP_ENV=dev (set LITESTREAM_ENABLE_IN_DEV=true to override)."
  exit 0
fi

if [[ -n "${DATABASE_URL:-}" ]]; then
  echo "Litestream skipped: DATABASE_URL is set (PostgreSQL mode)."
  exit 0
fi

LITESTREAM_DB_PATH="${STORAGE_DIR:-${REPO_ROOT}/storage}/plan_vault.db"
LITESTREAM_R2_BUCKET="${LITESTREAM_R2_BUCKET:-${R2_BUCKET:-${S3_BUCKET:-}}}"
LITESTREAM_R2_PATH="${LITESTREAM_R2_PATH:-db/${APP_ENV}/plan_vault.db}"
LITESTREAM_R2_REGION="${R2_REGION:-${S3_REGION:-auto}}"
LITESTREAM_R2_ENDPOINT="${R2_ENDPOINT_URL:-${S3_ENDPOINT_URL:-${R2_ACCOUNT_ID:+https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com}}}"
R2_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID:-${S3_ACCESS_KEY_ID:-}}"
R2_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY:-${S3_SECRET_ACCESS_KEY:-}}"

if [[ -z "$LITESTREAM_R2_BUCKET" || -z "$LITESTREAM_R2_ENDPOINT" || -z "$R2_ACCESS_KEY_ID" || -z "$R2_SECRET_ACCESS_KEY" ]]; then
  echo "Litestream skipped: Cloudflare R2 credentials/bucket not configured."
  exit 0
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
  echo "ERROR: litestream binary not found or not executable at $LITESTREAM_BIN" >&2
  exit 1
fi

CONFIG="${LITESTREAM_CONFIG:-${REPO_ROOT}/deploy/litestream/litestream.yml}"
if [[ ! -f "$CONFIG" ]]; then
  echo "ERROR: Litestream config not found at $CONFIG" >&2
  exit 1
fi

if [[ "$SUBCMD" == "restore-if-missing" ]]; then
  mkdir -p "$(dirname "$LITESTREAM_DB_PATH")"
  exec "$LITESTREAM_BIN" restore -if-db-not-exists -if-replica-exists -config "$CONFIG" "$LITESTREAM_DB_PATH"
else
  exec "$LITESTREAM_BIN" replicate -config "$CONFIG"
fi
