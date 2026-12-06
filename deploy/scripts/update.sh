#!/usr/bin/env bash
# ==============================================================================
# Plan Vault PWA - One-Step Application Update Script
# ==============================================================================
set -euo pipefail

INSTALL_DIR="${1:-/home/ubuntu/dwg_estimator}"

if [ "$EUID" -ne 0 ]; then
    echo "ERROR: Please run this script with sudo or as root:"
    echo "  sudo bash $0 [install_dir]"
    exit 1
fi

echo "=============================================================================="
echo ">> Updating Plan Vault PWA in $INSTALL_DIR..."
echo "=============================================================================="

cd "$INSTALL_DIR"

# 1. Pull latest code
echo ">> Pulling latest git changes..."
git pull

# 2. Update Python dependencies if requirements changed
echo ">> Updating backend Python packages..."
cd "$INSTALL_DIR/backend"
.venv/bin/pip install --upgrade pip
.venv/bin/pip install -r requirements.txt

# 3. Build frontend
echo ">> Building frontend assets..."
cd "$INSTALL_DIR/frontend"
npm install --no-audit --no-fund
npm run build
chown -R www-data:www-data "$INSTALL_DIR/frontend/dist"

# 4. Ensure swap headroom and restart backend service
echo ">> Ensuring storage/logs directory permissions & restarting FastAPI backend service..."
SWAP_MB=$(free -m | awk '/^Swap:/{print $2}')
if [ "${SWAP_MB:-0}" -lt 2048 ] && [ ! -f /swapfile ]; then
    echo ">> Provisioning 4G swapfile for LibreDWG memory spikes..."
    (
        (fallocate -l 4G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=4096 status=none) && \
        chmod 600 /swapfile && \
        mkswap /swapfile && \
        swapon /swapfile && \
        (grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab)
    ) || echo "WARNING: Could not configure swapfile"
fi
mkdir -p "$INSTALL_DIR/storage/logs" "$INSTALL_DIR/storage/victorialogs"
chown -R planvault:www-data "$INSTALL_DIR/storage"

PROTECT_HOME="true"
if [[ "$INSTALL_DIR" == /home/* ]]; then
    PROTECT_HOME="false"
fi

chmod +x "$INSTALL_DIR/deploy/scripts/litestream_run.sh" \
    "$INSTALL_DIR/scripts/restore_db.sh" \
    "$INSTALL_DIR/scripts/install_litestream.sh" \
    "$INSTALL_DIR/scripts/install_victorialogs.sh"

sed -e "s|/opt/dwg_estimator|$INSTALL_DIR|g" \
    -e "s|/home/ubuntu/dwg_estimator|$INSTALL_DIR|g" \
    -e "s|ProtectHome=true|ProtectHome=$PROTECT_HOME|g" \
    "$INSTALL_DIR/deploy/systemd/planvault.service" > /etc/systemd/system/planvault.service

if "$INSTALL_DIR/scripts/install_litestream.sh" /usr/local/bin; then
    sed -e "s|/opt/dwg_estimator|$INSTALL_DIR|g" \
        -e "s|/home/ubuntu/dwg_estimator|$INSTALL_DIR|g" \
        -e "s|ProtectHome=true|ProtectHome=$PROTECT_HOME|g" \
        "$INSTALL_DIR/deploy/systemd/litestream.service" > /etc/systemd/system/litestream.service
    systemctl daemon-reload
    systemctl enable litestream
    systemctl restart litestream
else
    echo "WARNING: Litestream installation failed; continuing without updating litestream service."
    systemctl daemon-reload
fi

if "$INSTALL_DIR/scripts/install_victorialogs.sh" /usr/local/bin; then
    sed -e "s|/opt/dwg_estimator|$INSTALL_DIR|g" \
        -e "s|/home/ubuntu/dwg_estimator|$INSTALL_DIR|g" \
        -e "s|ProtectHome=true|ProtectHome=$PROTECT_HOME|g" \
        "$INSTALL_DIR/deploy/systemd/victorialogs.service" > /etc/systemd/system/victorialogs.service
    systemctl daemon-reload
    systemctl enable victorialogs
    systemctl restart victorialogs
else
    echo "WARNING: VictoriaLogs installation failed; falling back to JSONL file logs only."
fi

if command -v ufw >/dev/null 2>&1; then
    ufw deny 8000/tcp comment 'Block Direct FastAPI Access' >/dev/null 2>&1 || true
    ufw deny 9428/tcp comment 'Block Direct VictoriaLogs Access' >/dev/null 2>&1 || true
fi

systemctl restart planvault

# 5. Reload Nginx
echo ">> Testing and reloading Nginx..."
nginx -t
systemctl reload nginx

echo "=============================================================================="
echo "✓ Update complete and application reloaded successfully!"
echo "=============================================================================="

