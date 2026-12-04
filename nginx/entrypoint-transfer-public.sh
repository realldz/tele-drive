#!/bin/sh
set -e

# Public data-plane nginx entrypoint (Transfer Node VPS). Renders
# nginx-transfer-public.conf.template via envsubst, self-signs fallback certs if
# missing, optionally enables the S3 Edge server block when ${S3_DOMAIN} is set,
# and launches nginx.

SSL_CERT_FILE="${SSL_CERT_FILE:-cert.pem}"
SSL_KEY_FILE="${SSL_KEY_FILE:-key.pem}"
S3_SSL_CERT_FILE="${S3_SSL_CERT_FILE:-${SSL_CERT_FILE}}"
S3_SSL_KEY_FILE="${S3_SSL_KEY_FILE:-${SSL_KEY_FILE}}"

CERT_PATH="/etc/nginx/ssl/${SSL_CERT_FILE}"
KEY_PATH="/etc/nginx/ssl/${SSL_KEY_FILE}"
S3_CERT_PATH="/etc/nginx/ssl/${S3_SSL_CERT_FILE}"
S3_KEY_PATH="/etc/nginx/ssl/${S3_SSL_KEY_FILE}"

# ─── Generate dummy cert for default_server (404 catch-all) ─────────
if [ ! -f /etc/nginx/ssl/dummy.crt ]; then
  echo "[nginx-transfer] Generating dummy self-signed cert..."
  openssl req -x509 -newkey rsa:2048 -keyout /etc/nginx/ssl/dummy.key \
    -out /etc/nginx/ssl/dummy.crt -days 3650 -nodes -subj "/CN=localhost" 2>/dev/null
fi

# ─── Generate self-signed cert for $TRANSFER_DOMAIN if missing ───────
if [ ! -f "${CERT_PATH}" ] || [ ! -f "${KEY_PATH}" ]; then
  DOMAIN="${TRANSFER_DOMAIN:-localhost}"
  echo "[nginx-transfer] No SSL cert found for '${DOMAIN}'. Generating self-signed cert..."
  openssl req -x509 -newkey rsa:2048 -keyout "${KEY_PATH}" \
    -out "${CERT_PATH}" -days 3650 -nodes -subj "/CN=${DOMAIN}" 2>/dev/null
  echo "[nginx-transfer] Self-signed cert created at ${CERT_PATH}"
fi

# ─── Generate self-signed cert for $S3_DOMAIN if separate & missing ──
if [ -n "${S3_DOMAIN:-}" ]; then
  if [ ! -f "${S3_CERT_PATH}" ] || [ ! -f "${S3_KEY_PATH}" ]; then
    echo "[nginx-transfer] No SSL cert found for S3 domain '${S3_DOMAIN}'. Generating self-signed cert..."
    openssl req -x509 -newkey rsa:2048 -keyout "${S3_KEY_PATH}" \
      -out "${S3_CERT_PATH}" -days 3650 -nodes -subj "/CN=${S3_DOMAIN}" 2>/dev/null
    echo "[nginx-transfer] Self-signed S3 cert created at ${S3_CERT_PATH}"
  fi
fi

# ─── Apply envsubst to template ──────────────────────────────────────
echo "[nginx-transfer] Rendering public data-plane config from template..."
export TRANSFER_DOMAIN="${TRANSFER_DOMAIN:-_}"
export SSL_CERT_FILE
export SSL_KEY_FILE
export S3_SSL_CERT_FILE
export S3_SSL_KEY_FILE

if [ -n "${S3_DOMAIN:-}" ]; then
  echo "[nginx-transfer] Enabling S3 Edge server block for S3_DOMAIN='${S3_DOMAIN}'..."
  export S3_DOMAIN
  envsubst '${TRANSFER_DOMAIN} ${S3_DOMAIN} ${SSL_CERT_FILE} ${SSL_KEY_FILE} ${S3_SSL_CERT_FILE} ${S3_SSL_KEY_FILE}' \
    < /etc/nginx/conf.d/nginx.conf.template \
    > /etc/nginx/conf.d/default.conf
else
  echo "[nginx-transfer] S3_DOMAIN unset — S3 Edge server block disabled."
  sed '/# BEGIN_S3_SERVER_BLOCK/,/# END_S3_SERVER_BLOCK/d' /etc/nginx/conf.d/nginx.conf.template \
    | envsubst '${TRANSFER_DOMAIN} ${SSL_CERT_FILE} ${SSL_KEY_FILE}' \
    > /etc/nginx/conf.d/default.conf
fi

# ─── Start nginx ─────────────────────────────────────────────────────
echo "[nginx-transfer] Starting nginx..."
exec nginx -g 'daemon off;'
