import * as crypto from 'crypto';
import {
  formatNodeTokenPrefix,
  generateNodeToken,
  hashNodeToken,
  signTransferToken,
  verifyTransferToken,
} from './transfer-node-token.util';

describe('transfer-node-token.util', () => {
  const secret = 'super-secret-jwt-key-for-tests';

  describe('NODE_TOKEN generation & hashing', () => {
    it('generates tdn_<48-hex> tokens with unique entropy', () => {
      const t1 = generateNodeToken();
      const t2 = generateNodeToken();
      expect(t1).toMatch(/^tdn_[0-9a-f]{48}$/);
      expect(t2).toMatch(/^tdn_[0-9a-f]{48}$/);
      expect(t1).not.toBe(t2);
    });

    it('hashes trimmed token with SHA-256 hex and formats prefix safely', () => {
      const raw = 'tdn_0123456789abcdef0123456789abcdef0123456789abcdef';
      const expected = crypto.createHash('sha256').update(raw).digest('hex');
      expect(hashNodeToken(`  ${raw} \n`)).toBe(expected);
      expect(formatNodeTokenPrefix(raw)).toBe('tdn_01234567...');
      expect(formatNodeTokenPrefix('tele-drive-local-node-token')).toBe(
        'tele-d...',
      );
      expect(formatNodeTokenPrefix('short')).toBe('sh...');
    });
  });

  describe('signTransferToken & verifyTransferToken', () => {
    it('signs and verifies Go-compatible <base64url(json)>.<base64url(hmac)> tokens', () => {
      const nowMs = 1_700_000_000_000;
      const token = signTransferToken(
        {
          fid: 'file-123',
          uid: 'user-456',
          st: 'share-abc',
          ip: '203.0.113.10',
          pur: 'download',
          nid: 'node-sg-1',
          ttlSeconds: 300,
          jti: 'jti-fixed-1',
        },
        secret,
        nowMs,
      );

      const parts = token.split('.');
      expect(parts).toHaveLength(2);

      // Verify exact HMAC-SHA256(jwtSecret, encodedPayload) wire contract
      const expectedHmac = crypto
        .createHmac('sha256', secret)
        .update(parts[0])
        .digest('base64url');
      expect(parts[1]).toBe(expectedHmac);

      const verified = verifyTransferToken(token, secret, nowMs + 60_000);
      expect(verified).toEqual({
        fid: 'file-123',
        uid: 'user-456',
        st: 'share-abc',
        ip: '203.0.113.10',
        pur: 'download',
        nid: 'node-sg-1',
        exp: 1_700_000_300,
        jti: 'jti-fixed-1',
      });
    });

    it('rejects expired, tampered, wrong-secret, or malformed tokens', () => {
      const nowMs = 1_700_000_000_000;
      const token = signTransferToken(
        { fid: 'file-1', pur: 'stream', ttlSeconds: 60 },
        secret,
        nowMs,
      );

      // Expired
      expect(verifyTransferToken(token, secret, nowMs + 61_000)).toBeNull();
      // Wrong secret
      expect(verifyTransferToken(token, 'wrong-secret', nowMs)).toBeNull();

      // Tampered payload
      const [, sig] = token.split('.');
      const evilPayload = Buffer.from(
        JSON.stringify({
          fid: 'other-file',
          uid: '',
          st: '',
          ip: '',
          pur: 'stream',
          nid: '',
          exp: 9_999_999_999,
          jti: 'x',
        }),
      ).toString('base64url');
      expect(
        verifyTransferToken(`${evilPayload}.${sig}`, secret, nowMs),
      ).toBeNull();

      // Malformed strings
      expect(verifyTransferToken('', secret, nowMs)).toBeNull();
      expect(verifyTransferToken('no-dot-here', secret, nowMs)).toBeNull();
      expect(verifyTransferToken('a.b.c', secret, nowMs)).toBeNull();
    });
  });
});
