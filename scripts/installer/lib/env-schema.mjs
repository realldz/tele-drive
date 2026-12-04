// scripts/installer/lib/env-schema.mjs
// Source of truth for per-topology env fields + validators.

import { normalizeTopology } from './topology.mjs';

export const isRequired = (v) => (v && v.length > 0 ? null : 'required');
export const isExact32 = (v) => (v && v.length === 32 ? null : 'must be exactly 32 characters');
export const isNumeric = (v) => (/^\d+$/.test(v) ? null : 'must be numeric');
export const isPositiveInt = (v) => (/^\d+$/.test(v) && Number(v) >= 1 ? null : 'must be an integer >= 1');
export const isIpv4 = (v) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v || '');
  if (!m) return 'must be a valid IPv4 address';
  if (m.slice(1).some((o) => Number(o) > 255)) return 'must be a valid IPv4 address';
  return null;
};

export const isFilename = (v) => {
  if (!v) return null;
  return /^[A-Za-z0-9._-]+$/.test(v) ? null : 'must be a bare filename (letters, digits, . _ -)';
};

export const isHostname = (v) =>
  (/^[A-Za-z0-9.-]+(:\d+)?$/.test(v || '') ? null : 'must be a bare hostname (no scheme, path, or spaces)');

export const isTunnelUrl = (v) =>
  (/^wss?:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[^\s]*)?$/.test(v || '')
    ? null
    : 'must be a ws:// or wss:// tunnel URL (e.g. wss://app.example.com/api/v1/internal/node-tunnel)');

export const isNodeToken = (v) =>
  (/^[A-Za-z0-9._-]{8,}$/.test(v || '')
    ? null
    : 'must be a valid node token (min 8 chars, letters, digits, . _ -)');

export const isDbIdentifier = (v) =>
  /^[a-z_][a-z0-9_]{0,62}$/.test(v || '') ? null : 'must be a lowercase identifier [a-z_][a-z0-9_]* (max 63 chars)';
export const isPort = (v) =>
  (/^\d{1,5}$/.test(v || '') && Number(v) >= 1 && Number(v) <= 65535 ? null : 'must be an integer 1..65535');
export const isDbHost = (v) =>
  /^[A-Za-z0-9.-]+$/.test(v || '') ? null : 'must be a bare hostname or IPv4 (no scheme, path, or spaces)';
export const isDbPassword = (v) => (/\s/.test(v || '') ? 'must not contain whitespace' : null);

const req = (validate) => (v) => isRequired(v) ?? (validate ? validate(v) : null);

export const isImageTag = (v) =>
  /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v || '')
    ? null
    : 'must be a valid image tag (letters, digits, . _ -)';

const CDN_CACHE_MODES = ['disabled', 'revalidate', 'full'];
const CDN_PUBLIC_S3_MODES = ['inherit', ...CDN_CACHE_MODES];
export const isCdnPublicS3Mode = (v) =>
  (CDN_PUBLIC_S3_MODES.includes(v) ? null : 'must be one of: inherit | disabled | revalidate | full');
export const isCdnMode = (v) =>
  (CDN_CACHE_MODES.includes(v) ? null : 'must be one of: disabled | revalidate | full');
export const isCdnTtl = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 30 && n <= 604800 ? null : 'must be an integer 30..604800';
};
export const isCdnWindow = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 86400 ? null : 'must be an integer 0..86400';
};
export const isPurgeProvider = (v) =>
  (['none', 'cloudflare'].includes(v) ? null : 'must be one of: none | cloudflare');
export const isZoneId = (v) =>
  (/^[0-9a-fA-F]{32}$/.test(v) ? null : 'must be the 32-hex-char Cloudflare zone ID');
export const isOriginUrl = (v) =>
  (/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(v || '') ? null : 'must be an http(s)://origin with no path');

export const isImagePrefix = (v) =>
  /^[a-z0-9][a-z0-9./_-]*$/.test(v || '')
    ? null
    : 'must be a lowercase registry path (registry/owner/repo)';

const IMAGE_FIELDS = (file) => [
  { key: 'TELE_DRIVE_IMAGE_TAG', file, prompt: 'Image tag to deploy (blank = latest; e.g. sha-1a2b3c4)', validate: isImageTag, required: false },
  { key: 'TELE_DRIVE_IMAGE_PREFIX', file, prompt: 'Image registry prefix (blank = ghcr.io/realldz/tele-drive)', validate: isImagePrefix, required: false },
];

const CDN_CACHE = (file) => [
  { key: 'CDN_CACHE_MODE', file, prompt: 'Data-plane CDN cache mode (blank = disabled; disabled|revalidate|full)', validate: isCdnMode, required: false },
  { key: 'CDN_CACHE_TTL_SECONDS', file, prompt: 'CDN cache TTL seconds for full mode (blank = default 3600)', validate: isCdnTtl, required: false },
  { key: 'CDN_CACHE_WINDOW_SECONDS', file, prompt: 'Token-exp quantization window seconds (blank = off; recommend 300 when caching)', validate: isCdnWindow, required: false },
  { key: 'CDN_CACHE_MODE_PUBLIC_S3', file, prompt: 'Public S3 route cache mode override (blank = inherit CDN_CACHE_MODE)', validate: isCdnPublicS3Mode, required: false },
];
const CDN_PURGE = (file) => [
  { key: 'CDN_PURGE_PROVIDER', file, prompt: 'CDN purge provider (blank = none; none|cloudflare)', validate: isPurgeProvider, required: false },
  { key: 'CLOUDFLARE_API_TOKEN', file, prompt: 'Cloudflare API token with Zone.Cache Purge (blank = unused)', validate: null, required: false, secret: true },
  { key: 'CDN_CACHE_PURGE_ZONE', file, prompt: 'Cloudflare zone ID 32-hex (blank = unused)', validate: isZoneId, required: false },
  { key: 'CDN_CACHE_PURGE_BASE', file, prompt: 'Data-plane origin for purge URLs (blank = PUBLIC_TRANSFER_URL; https://host[:port])', validate: isOriginUrl, required: false },
];

// Shared backend/.env fields (only topologies that run NestJS core: mono, scale, core).
// Standalone Transfer Node VPS hosts pull secrets dynamically over the WSS tunnel.
const BACKEND_FIELDS = [
  { key: 'DATABASE_URL', file: 'backend/.env', prompt: 'Postgres connection URL', validate: req(), required: true },
  { key: 'TELEGRAM_BOT_TOKEN', file: 'backend/.env', prompt: 'Telegram bot token (seeded into Bot Vault on boot)', validate: req(), required: true, secret: true },
  { key: 'TELEGRAM_CHAT_ID', file: 'backend/.env', prompt: 'Telegram chat ID', validate: req(), required: true },
  { key: 'JWT_SECRET', file: 'backend/.env', prompt: 'JWT signing secret', validate: req(), required: true, secret: true },
  { key: 'MASTER_SECRET', file: 'backend/.env', prompt: 'Master secret (exactly 32 chars)', validate: req(isExact32), required: true, secret: true },
];

const TELEGRAM_APP = (file) => [
  { key: 'TELEGRAM_API_ID', file, prompt: 'Telegram API ID (numeric)', validate: req(isNumeric), required: true },
  { key: 'TELEGRAM_API_HASH', file, prompt: 'Telegram API hash', validate: req(), required: true, secret: true },
];

const POSTGRES = (file) => [
  { key: 'POSTGRES_USER', file, prompt: 'Postgres role (blank = tele_drive)', validate: isDbIdentifier, required: false },
  { key: 'POSTGRES_DB', file, prompt: 'Postgres database (blank = tele_drive)', validate: isDbIdentifier, required: false },
  { key: 'POSTGRES_PASSWORD', file, prompt: 'Postgres password (auto-generated if blank)', validate: isDbPassword, required: false, secret: true },
];

const REDIS = (file) => ({
  key: 'REDIS_PASSWORD', file, prompt: 'Redis password (auto-generated if blank)', validate: null, required: true, secret: true,
});

const BOOTSTRAP_TOKEN = (file) => ({
  key: 'LOCAL_NODE_BOOTSTRAP_TOKEN', file, prompt: 'Local Transfer Node bootstrap token (auto-generated if blank)', validate: isNodeToken, required: false, secret: true,
});

const SCHEMA = {
  mono: [
    ...TELEGRAM_APP('.env'),
    REDIS('.env'),
    BOOTSTRAP_TOKEN('.env'),
    { key: 'APP_DOMAIN', file: '.env', prompt: 'Public app domain (blank = catch-all)', validate: isHostname, required: false },
    { key: 'S3_DOMAIN', file: '.env', prompt: 'Dedicated S3 domain (blank = s3.example.com)', validate: isHostname, required: false },
    ...IMAGE_FIELDS('.env'),
    ...BACKEND_FIELDS,
    ...CDN_CACHE('backend/.env'),
    ...CDN_PURGE('backend/.env'),
  ],
  scale: [
    ...TELEGRAM_APP('.env'),
    REDIS('.env'),
    BOOTSTRAP_TOKEN('.env'),
    { key: 'APP_DOMAIN', file: '.env', prompt: 'Public app domain (blank = catch-all)', validate: isHostname, required: false },
    { key: 'S3_DOMAIN', file: '.env', prompt: 'Dedicated S3 domain (blank = s3.example.com)', validate: isHostname, required: false },
    ...IMAGE_FIELDS('.env'),
    ...BACKEND_FIELDS,
    ...CDN_CACHE('backend/.env'),
    ...CDN_PURGE('backend/.env'),
  ],
  // Pure Control-Plane Host: zero NFS, zero GO_HOST, zero CORE_PRIVATE_IP.
  core: [
    { key: 'APP_DOMAIN', file: '.env.core', prompt: 'Public app domain for web UI & WSS node tunnel (e.g. app.example.com)', validate: isHostname, required: false },
    { key: 'S3_DOMAIN', file: '.env.core', prompt: 'Dedicated S3 domain advertised to clients (blank = s3.example.com)', validate: isHostname, required: false },
    { key: 'DB_HOST', file: '.env.core', prompt: 'Postgres host reachable from this core (blank = local container)', validate: isDbHost, required: false },
    { key: 'DB_PORT', file: '.env.core', prompt: 'Postgres port on DB_HOST (blank = 5432)', validate: isPort, required: false },
    ...POSTGRES('.env.core'),
    { key: 'PUBLIC_TRANSFER_URL', file: 'backend/.env', prompt: 'Fallback transfer origin (blank = dynamic per-node publicUrl routing)', validate: isOriginUrl, required: false },
    REDIS('.env.core'),
    ...IMAGE_FIELDS('.env.core'),
    ...BACKEND_FIELDS,
    ...CDN_CACHE('backend/.env'),
    ...CDN_PURGE('backend/.env'),
  ],
  // Standalone Transfer Node VPS: zero NFS, zero Redis, zero backend/.env!
  go: [
    { key: 'CORE_TUNNEL_URL', file: '.env.transfer', prompt: 'Core WSS tunnel URL (e.g. wss://app.example.com/api/v1/internal/node-tunnel)', validate: req(isTunnelUrl), required: true },
    { key: 'NODE_TOKEN', file: '.env.transfer', prompt: 'Transfer Node token from Admin UI (/admin/nodes)', validate: req(isNodeToken), required: true, secret: true },
    { key: 'TRANSFER_DOMAIN', file: '.env.transfer', prompt: 'Public transfer domain on this VPS (e.g. sg1.dl.example.com)', validate: req(isHostname), required: true },
    { key: 'S3_DOMAIN', file: '.env.transfer', prompt: 'Optional S3 Edge domain served by this VPS (blank = disabled)', validate: isHostname, required: false },
    { key: 'SSL_CERT_FILE', file: '.env.transfer', prompt: 'TLS cert filename in ./nginx/ssl (blank = self-signed)', validate: isFilename, required: false },
    { key: 'SSL_KEY_FILE', file: '.env.transfer', prompt: 'TLS key filename in ./nginx/ssl (blank = self-signed)', validate: isFilename, required: false },
    ...TELEGRAM_APP('.env.transfer'),
    ...IMAGE_FIELDS('.env.transfer'),
  ],
  db: [
    { key: 'DB_PRIVATE_IP', file: '.env.db', prompt: 'Private IP THIS db host publishes Postgres on', validate: req(isIpv4), required: true },
    { key: 'DB_PORT', file: '.env.db', prompt: 'Host port for Postgres (blank = 5432)', validate: isPort, required: false },
    ...POSTGRES('.env.db'),
  ],
};

export function fieldsFor(topology) {
  const canonical = normalizeTopology(topology);
  const fields = SCHEMA[canonical];
  if (!fields) throw new Error(`unknown topology: ${topology}`);
  return fields;
}

export function deriveValues(topology, values) {
  const canonical = normalizeTopology(topology);
  const out = [];
  if (canonical === 'core' && values.DB_HOST) {
    const user = values.POSTGRES_USER || 'tele_drive';
    const pass = values.POSTGRES_PASSWORD || '';
    const db = values.POSTGRES_DB || 'tele_drive';
    const port = values.DB_PORT || '5432';
    if (!pass) return out;
    const url = `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${values.DB_HOST}:${port}/${encodeURIComponent(db)}`;
    out.push({ key: 'DATABASE_URL', file: '.env.core', value: url });
  }
  return out;
}

export function validateValues(topology, values) {
  const canonical = normalizeTopology(topology);
  const errors = [];
  for (const f of fieldsFor(canonical)) {
    const v = values[f.key];
    if (v === undefined || v === '') {
      const derived = f.key === 'DATABASE_URL' && canonical === 'core' && (values.DB_HOST ?? '') !== '';
      if (f.required && !derived && f.key !== 'REDIS_PASSWORD') errors.push(`${f.key}: required`);
      continue;
    }
    if (f.validate) {
      const err = f.validate(v);
      if (err) errors.push(`${f.key}: ${err}`);
    }
  }

  if (canonical === 'core' && (values.DB_HOST ?? '') !== '' && (values.POSTGRES_PASSWORD ?? '') === '') {
    errors.push('POSTGRES_PASSWORD: required when DB_HOST is set (use the password the db host generated)');
  }

  if (
    canonical === 'go'
    && values.TRANSFER_DOMAIN
    && values.S3_DOMAIN
    && values.TRANSFER_DOMAIN.toLowerCase() === values.S3_DOMAIN.toLowerCase()
  ) {
    errors.push('S3_DOMAIN: must differ from TRANSFER_DOMAIN');
  }

  return errors;
}
