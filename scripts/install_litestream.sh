#!/usr/bin/env bash
set -euo pipefail

# Idempotent installer for Litestream (FOSS SQLite continuous replication).
# Usage: ./scripts/install_litestream.sh [install_dir] [--force]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

INSTALL_DIR="${REPO_ROOT}/.cache/litestream"
FORCE=0

for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    -*) echo "Unknown flag: $arg" >&2; exit 1 ;;
    *) INSTALL_DIR="$arg" ;;
  esac
done

BIN_PATH="${INSTALL_DIR}/litestream"
if [[ -x "$BIN_PATH" && "$FORCE" -eq 0 ]]; then
  echo "Litestream already installed at $BIN_PATH"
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

TAG="${LITESTREAM_VERSION:-}"
if [[ -n "$TAG" ]]; then
  RELEASE_API="https://api.github.com/repos/benbjohnson/litestream/releases/tags/${TAG}"
else
  RELEASE_API="https://api.github.com/repos/benbjohnson/litestream/releases/latest"
fi

ASSET_URL="$(curl -fsSL "$RELEASE_API" | OS="$OS" ARCH="$ARCH" python3 -c '
import json, os, sys
release = json.load(sys.stdin)
os_name = os.environ["OS"]
arch = os.environ["ARCH"]
arch_aliases = ("x86_64", "amd64") if arch == "amd64" else ("arm64", "aarch64")
targets = [f"{os_name}-{a}" for a in arch_aliases]
urls = [a.get("browser_download_url", "") for a in release.get("assets", [])]
for ext in (".tar.gz", ".zip"):
    for t in targets:
        for u in urls:
            name = u.rsplit("/", 1)[-1].lower()
            if name.startswith("litestream-") and not name.startswith("litestream-vfs-") and t in name and name.endswith(ext):
                print(u)
                sys.exit(0)
sys.exit(1)
')"

if [[ -z "$ASSET_URL" ]]; then
  echo "Failed to find Litestream release asset for ${OS}-${ARCH}" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading ${ASSET_URL}..."
if [[ "$ASSET_URL" == *.zip ]]; then
  curl -fsSL "$ASSET_URL" -o "${TMP_DIR}/archive.zip"
  unzip -q "${TMP_DIR}/archive.zip" -d "$TMP_DIR"
else
  curl -fsSL "$ASSET_URL" -o "${TMP_DIR}/archive.tar.gz"
  tar -xzf "${TMP_DIR}/archive.tar.gz" -C "$TMP_DIR"
fi

EXTRACTED="$(find "$TMP_DIR" -maxdepth 3 -type f -name 'litestream' | head -n 1)"
if [[ -z "$EXTRACTED" ]]; then
  echo "Failed to locate litestream binary in archive" >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
mv "$EXTRACTED" "$BIN_PATH"
chmod +x "$BIN_PATH"
echo "Installed Litestream ($("$BIN_PATH" version 2>/dev/null || echo 'unknown version')) to $BIN_PATH"
