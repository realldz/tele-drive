import * as crypto from 'crypto';
import type {
  SignTransferTokenInput,
  StatelessTransferTokenPayload,
  TransferTokenPurpose,
} from './transfer-node.types';

const VALID_PURPOSES = new Set<TransferTokenPurpose>([
  'download',
  'preview',
  'stream',
]);

const DEFAULT_TOKEN_TTL_SECONDS = 300;
const NODE_TOKEN_PREFIX = 'tdn_';
const NODE_TOKEN_HEX_BYTES = 24; // 48 hex characters

/**
 * Generates a cryptographically random Transfer Node API token: `tdn_<48-hex>`.
 */
export function generateNodeToken(): string {
  return `${NODE_TOKEN_PREFIX}${crypto.randomBytes(NODE_TOKEN_HEX_BYTES).toString('hex')}`;
}

/**
 * Computes the hex-encoded SHA-256 hash of a raw NODE_TOKEN for database storage/lookup.
 */
export function hashNodeToken(rawToken: string): string {
  return crypto
    .createHash('sha256')
    .update(rawToken.trim(), 'utf8')
    .digest('hex');
}

/**
 * Extracts a safe display prefix for UI listing (e.g. `tdn_a1b2c3d4...`).
 */
export function formatNodeTokenPrefix(rawToken: string): string {
  const trimmed = rawToken.trim();
  if (trimmed.startsWith(NODE_TOKEN_PREFIX) && trimmed.length > 12) {
    return `${trimmed.slice(0, 12)}...`;
  }
  const visibleLen = Math.min(6, Math.max(2, Math.floor(trimmed.length / 4)));
  return `${trimmed.slice(0, visibleLen)}...`;
}

/**
 * Signs a stateless transfer token shared with Go Transfer Nodes:
 *   `<base64url(payloadJson)>.<base64url(hmacSha256)>`
 *
 * Uses `HMAC-SHA256(jwtSecret, base64url(payloadJson))` so Go's `internal/token`
 * verifier validates tokens locally with zero Redis round-trips.
 */
export function signTransferToken(
  input: SignTransferTokenInput,
  jwtSecret: string,
  nowMs: number = Date.now(),
): string {
  if (!jwtSecret) {
    throw new Error('jwtSecret is required to sign transfer tokens');
  }
  if (!input.fid || !VALID_PURPOSES.has(input.pur)) {
    throw new Error('Invalid transfer token fid or purpose');
  }

  const nowSec = Math.floor(nowMs / 1000);
  const exp =
    typeof input.exp === 'number'
      ? Math.floor(input.exp)
      : nowSec + (input.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS);

  const payload: StatelessTransferTokenPayload = {
    fid: input.fid,
    uid: input.uid ?? '',
    st: input.st ?? '',
    ip: input.ip ?? '',
    pur: input.pur,
    nid: input.nid ?? '',
    exp,
    jti: input.jti ?? crypto.randomUUID(),
  };

  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const signature = crypto
    .createHmac('sha256', jwtSecret)
    .update(encodedPayload)
    .digest('base64url');

  return `${encodedPayload}.${signature}`;
}

/**
 * Verifies a stateless transfer token signature, shape, and expiration.
 * Returns the decoded payload when valid, or `null` if tampered, malformed, or expired.
 */
export function verifyTransferToken(
  token: string,
  jwtSecret: string,
  nowMs: number = Date.now(),
): StatelessTransferTokenPayload | null {
  if (!token || !jwtSecret || typeof token !== 'string') {
    return null;
  }

  const dotIdx = token.indexOf('.');
  if (
    dotIdx <= 0 ||
    dotIdx === token.length - 1 ||
    token.indexOf('.', dotIdx + 1) !== -1
  ) {
    return null;
  }

  const encodedPayload = token.slice(0, dotIdx);
  const providedSigB64 = token.slice(dotIdx + 1);

  try {
    const providedSig = Buffer.from(providedSigB64, 'base64url');
    const expectedSig = crypto
      .createHmac('sha256', jwtSecret)
      .update(encodedPayload)
      .digest();

    if (
      providedSig.length !== expectedSig.length ||
      !crypto.timingSafeEqual(providedSig, expectedSig)
    ) {
      return null;
    }

    const rawJson = Buffer.from(encodedPayload, 'base64url').toString('utf8');
    const parsed = JSON.parse(
      rawJson,
    ) as Partial<StatelessTransferTokenPayload>;

    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.fid !== 'string' ||
      parsed.fid.length === 0 ||
      typeof parsed.pur !== 'string' ||
      !VALID_PURPOSES.has(parsed.pur) ||
      typeof parsed.exp !== 'number' ||
      !Number.isFinite(parsed.exp)
    ) {
      return null;
    }

    const nowSec = Math.floor(nowMs / 1000);
    if (nowSec > parsed.exp) {
      return null;
    }

    return {
      fid: parsed.fid,
      uid: typeof parsed.uid === 'string' ? parsed.uid : '',
      st: typeof parsed.st === 'string' ? parsed.st : '',
      ip: typeof parsed.ip === 'string' ? parsed.ip : '',
      pur: parsed.pur,
      nid: typeof parsed.nid === 'string' ? parsed.nid : '',
      exp: parsed.exp,
      jti: typeof parsed.jti === 'string' ? parsed.jti : '',
    };
  } catch {
    return null;
  }
}
