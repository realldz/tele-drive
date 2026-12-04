// scripts/installer/lib/secrets.mjs
// Generate strong secrets (REDIS_PASSWORD, POSTGRES_PASSWORD, LOCAL_NODE_BOOTSTRAP_TOKEN)
// idempotently without overwriting existing values.

import { randomBytes } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const MAX_UNBIASED_BYTE = 256 - (256 % ALPHABET.length);

export function generateRedisPassword(length = 40) {
  const out = [];
  let bytes = randomBytes(length);

  while (out.length < length) {
    for (const byte of bytes) {
      if (byte >= MAX_UNBIASED_BYTE) continue;
      out.push(ALPHABET[byte % ALPHABET.length]);
      if (out.length === length) break;
    }
    if (out.length < length) bytes = randomBytes(length - out.length);
  }
  return out.join('');
}

export function ensureRedisPassword(existing) {
  if (typeof existing === 'string' && existing.length > 0) return existing;
  return generateRedisPassword(40);
}

export function ensurePostgresPassword(existing) {
  if (typeof existing === 'string' && existing.length > 0) return existing;
  return generateRedisPassword(40);
}

export function generateBootstrapToken() {
  return `tdn_${randomBytes(24).toString('hex')}`;
}

export function ensureBootstrapToken(existing) {
  if (typeof existing === 'string' && existing.length > 0) return existing;
  return generateBootstrapToken();
}
