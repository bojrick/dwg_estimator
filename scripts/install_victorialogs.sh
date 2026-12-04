#!/usr/bin/env bash
set -euo pipefail

# Idempotent installer for VictoriaLogs (FOSS single-binary log engine).
# Usage: ./scripts/install_victorialogs.sh [install_dir] [--force]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

INSTALL_DIR="${REPO_ROOT}/.cache/victorialogs"
FORCE=0

for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    -*) echo "Unknown flag: $arg" >&2; exit 1 ;;
    *) INSTALL_DIR="$arg" ;;
  esac
done

BIN_PATH="${INSTALL_DIR}/victoria-logs-prod"
if [[ -x "$BIN_PATH" && "$FORCE" -eq 0 ]]; then
  echo "VictoriaLogs already installed at $BIN_PATH"
  exit 0
fi

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
case "$OS" in
  darwin|linux) ;;
  *) echo "Unsupported OS: $OS" >&2; exit 1 ;;
esac
case "$ARCH" in
  x86_64|amd64) ARCH="amd64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

TAG="${VICTORIALOGS_VERSION:-}"
if [[ -z "$TAG" ]]; then
  TAG="$(curl -fsSL https://api.github.com/repos/VictoriaMetrics/VictoriaLogs/releases/latest \
    | python3 -c 'import sys,json; print(json.load(sys.stdin)["tag_name"])')"
fi

ASSET="victoria-logs-${OS}-${ARCH}-${TAG}.tar.gz"
URL="https://github.com/VictoriaMetrics/VictoriaLogs/releases/download/${TAG}/${ASSET}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading ${URL}..."
curl -fsSL "$URL" -o "${TMP_DIR}/archive.tar.gz"

mkdir -p "$INSTALL_DIR"
tar -xzf "${TMP_DIR}/archive.tar.gz" -C "$TMP_DIR"

EXTRACTED="$(find "$TMP_DIR" -maxdepth 2 -type f -name 'victoria-logs*' ! -name '*.tar.gz' | head -n 1)"
if [[ -z "$EXTRACTED" ]]; then
  echo "Failed to locate victoria-logs binary in archive" >&2
  exit 1
fi

mv "$EXTRACTED" "$BIN_PATH"
chmod +x "$BIN_PATH"
echo "Installed VictoriaLogs (${TAG}) to $BIN_PATH"
