export interface NodeSnippetParams {
  nodeName: string;
  rawToken: string;
  publicUrl?: string | null;
  corePublicOrigin?: string | null;
  s3Domain?: string | null;
}

export function normalizePublicUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const host = trimmed.replace(/^\/+/, '');
  if (!host) return null;
  const lower = host.toLowerCase();
  const scheme =
    lower === 'localhost' ||
    lower.startsWith('localhost:') ||
    lower === '127.0.0.1' ||
    lower.startsWith('127.0.0.1:')
      ? 'http://'
      : 'https://';
  return `${scheme}${host}`;
}

export function deriveCoreTunnelUrl(rawOrigin?: string | null): string {
  const cleaned = (rawOrigin ?? '').split(',')[0].trim().replace(/\/+$/, '');

  if (!cleaned) {
    return 'wss://<your-core-domain>/api/v1/internal/node-tunnel';
  }

  try {
    const parsed = new URL(
      cleaned.includes('://') ? cleaned : `https://${cleaned}`,
    );
    const wsProto = parsed.protocol === 'http:' ? 'ws:' : 'wss:';
    const isDirectBackend = parsed.port === '3001';
    const path = isDirectBackend
      ? '/v1/internal/node-tunnel'
      : '/api/v1/internal/node-tunnel';
    return `${wsProto}//${parsed.host}${path}`;
  } catch {
    return 'wss://<your-core-domain>/api/v1/internal/node-tunnel';
  }
}

function extractDomainFromUrl(rawUrl?: string | null): string {
  if (!rawUrl) return 'dl.example.com';
  try {
    const parsed = new URL(
      rawUrl.includes('://') ? rawUrl : `https://${rawUrl}`,
    );
    return parsed.hostname || 'dl.example.com';
  } catch {
    return 'dl.example.com';
  }
}

export function buildTransferNodeSnippets(params: NodeSnippetParams): {
  composeSnippet: string;
  dockerRunCommand: string;
} {
  const coreTunnelUrl = deriveCoreTunnelUrl(params.corePublicOrigin);
  const transferDomain = extractDomainFromUrl(params.publicUrl);
  const publicUrl =
    normalizePublicUrl(params.publicUrl) ?? `https://${transferDomain}`;
  const rawS3Domain = (params.s3Domain ?? '').trim();
  const s3Domain =
    !rawS3Domain || rawS3Domain.toLowerCase() === 's3.example.com'
      ? ''
      : rawS3Domain;

  const composeSnippet = [
    `# Transfer Node: ${params.nodeName}`,
    '# Save as docker-compose.transfer.yml and run: docker compose -f docker-compose.transfer.yml up -d',
    'services:',
    '  telegram-bot-api:',
    '    image: aiogram/telegram-bot-api:latest',
    '    environment:',
    '      TELEGRAM_API_ID: ${TELEGRAM_API_ID}',
    '      TELEGRAM_API_HASH: ${TELEGRAM_API_HASH}',
    '      TELEGRAM_LOCAL: "1"',
    '    volumes:',
    '      - telegram-data:/var/lib/telegram-bot-api',
    '    restart: unless-stopped',
    '',
    '  nginx-fastpath:',
    '    image: ghcr.io/realldz/tele-drive-nginx-fastpath:latest',
    '    volumes:',
    '      - telegram-data:/var/lib/telegram-bot-api-data:ro',
    '    depends_on:',
    '      - telegram-bot-api',
    '    restart: unless-stopped',
    '',
    '  backend-transfer:',
    '    image: ghcr.io/realldz/tele-drive-backend-transfer-go:latest',
    '    environment:',
    '      PORT: "3001"',
    `      CORE_TUNNEL_URL: "${coreTunnelUrl}"`,
    `      NODE_TOKEN: "${params.rawToken}"`,
    `      PUBLIC_URL: "${publicUrl}"`,
    '      TELEGRAM_API_ROOT: "http://nginx-fastpath:8088"',
    '      UPLOAD_BUFFER_DIR: "/data/upload-buffer"',
    `      S3_DOMAIN: "${s3Domain}"`,
    '    volumes:',
    '      - upload-buffer:/data/upload-buffer',
    '      - transfer-logs:/app/.logs',
    '    depends_on:',
    '      - nginx-fastpath',
    '    restart: unless-stopped',
    '',
    '  nginx-public:',
    '    image: ghcr.io/realldz/tele-drive-nginx-transfer-public:latest',
    '    environment:',
    `      TRANSFER_DOMAIN: "${transferDomain}"`,
    `      S3_DOMAIN: "${s3Domain}"`,
    '      SSL_CERT_FILE: "cert.pem"',
    '      SSL_KEY_FILE: "key.pem"',
    '    volumes:',
    '      - ./nginx/ssl:/etc/nginx/ssl',
    '    ports:',
    '      - "80:80"',
    '      - "443:443"',
    '    depends_on:',
    '      - backend-transfer',
    '    restart: unless-stopped',
    '',
    'volumes:',
    '  telegram-data:',
    '  upload-buffer:',
    '  transfer-logs:',
  ].join('\n');

  const dockerRunCommand = [
    'docker run -d --name tele-drive-transfer \\',
    '  --restart unless-stopped \\',
    `  -e CORE_TUNNEL_URL="${coreTunnelUrl}" \\`,
    `  -e NODE_TOKEN="${params.rawToken}" \\`,
    `  -e PUBLIC_URL="${publicUrl}" \\`,
    '  -e TELEGRAM_API_ROOT="http://nginx-fastpath:8088" \\',
    '  -e UPLOAD_BUFFER_DIR="/data/upload-buffer" \\',
    `  -e S3_DOMAIN="${s3Domain}" \\`,
    '  -v tele-drive-upload-buffer:/data/upload-buffer \\',
    '  -v tele-drive-transfer-logs:/app/.logs \\',
    '  ghcr.io/realldz/tele-drive-backend-transfer-go:latest',
  ].join('\n');

  return { composeSnippet, dockerRunCommand };
}
