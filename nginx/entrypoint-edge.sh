#!/bin/sh
set -e

SSL_CERT_FILE="${SSL_CERT_FILE:-cert.pem}"
SSL_KEY_FILE="${SSL_KEY_FILE:-key.pem}"
CERT_PATH="/etc/nginx/ssl/${SSL_CERT_FILE}"
KEY_PATH="/etc/nginx/ssl/${SSL_KEY_FILE}"

# ─── Generate dummy cert for default_server (404 catch-all) ─────────
if [ ! -f /etc/nginx/ssl/dummy.crt ]; then
  echo "[nginx-edge] Generating dummy self-signed cert..."
  openssl req -x509 -newkey rsa:2048 -keyout /etc/nginx/ssl/dummy.key \
    -out /etc/nginx/ssl/dummy.crt -days 3650 -nodes -subj "/CN=localhost" 2>/dev/null
fi

# ─── Generate self-signed cert for $APP_DOMAIN if missing ────────────
if [ ! -f "${CERT_PATH}" ] || [ ! -f "${KEY_PATH}" ]; then
  DOMAIN="${APP_DOMAIN:-localhost}"
  echo "[nginx-edge] No SSL cert found for '${DOMAIN}'. Generating self-signed cert..."
  openssl req -x509 -newkey rsa:2048 -keyout "${KEY_PATH}" \
    -out "${CERT_PATH}" -days 3650 -nodes -subj "/CN=${DOMAIN}" 2>/dev/null
  echo "[nginx-edge] Self-signed cert created at ${CERT_PATH}"
fi

# ─── Expand optional GO_UPSTREAM into upstream server lines ──────────
# In the distributed Transfer Node topology, clients connect directly to each
# Transfer Node's publicUrl / S3_DOMAIN, so GO_UPSTREAM is optional and empty
# by default. When set (comma/space-separated host:port list), nginx-edge also
# proxies edge data-plane routes across to those Go hosts for legacy fallback.
GO_UPSTREAM_SERVERS=""
GO_UPSTREAM_ENABLED="0"
for target in $(echo "${GO_UPSTREAM:-}" | tr ',' ' '); do
  [ -z "${target}" ] && continue
  case "${target}" in
    :*) continue ;; # Ignore malformed ":3001" if GO_HOST was left empty
  esac
  GO_UPSTREAM_SERVERS="${GO_UPSTREAM_SERVERS}    server ${target} max_fails=3 fail_timeout=30s;
"
  GO_UPSTREAM_ENABLED="1"
done

if [ "${GO_UPSTREAM_ENABLED}" = "1" ]; then
  echo "[nginx-edge] Go data-plane upstream servers:"
  echo "${GO_UPSTREAM_SERVERS}"
else
  echo "[nginx-edge] GO_UPSTREAM is unset — pure control-plane mode (direct Transfer Node routing)."
  GO_UPSTREAM_SERVERS="    server 127.0.0.1:65535;
"
fi

# ─── Apply envsubst to template ──────────────────────────────────────
echo "[nginx-edge] Rendering edge config from template..."
export APP_DOMAIN="${APP_DOMAIN:-_}"
export S3_DOMAIN="${S3_DOMAIN:-s3.example.com}"
export SSL_CERT_FILE="${SSL_CERT_FILE}"
export SSL_KEY_FILE="${SSL_KEY_FILE}"
export GO_UPSTREAM_SERVERS
export GO_UPSTREAM_ENABLED
envsubst '${APP_DOMAIN} ${S3_DOMAIN} ${SSL_CERT_FILE} ${SSL_KEY_FILE} ${GO_UPSTREAM_SERVERS} ${GO_UPSTREAM_ENABLED}' \
  < /etc/nginx/conf.d/nginx.conf.template \
  > /etc/nginx/conf.d/default.conf

# ─── Start nginx ─────────────────────────────────────────────────────
echo "[nginx-edge] Starting nginx..."
exec nginx -g 'daemon off;'
