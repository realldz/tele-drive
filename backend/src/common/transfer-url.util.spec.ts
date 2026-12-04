import { buildTransferUrl, getPublicTransferOrigin } from './transfer-url.util';

describe('transfer-url.util', () => {
  const prev = process.env.PUBLIC_TRANSFER_URL;

  afterEach(() => {
    if (prev === undefined) delete process.env.PUBLIC_TRANSFER_URL;
    else process.env.PUBLIC_TRANSFER_URL = prev;
  });

  describe('getPublicTransferOrigin', () => {
    it('returns null when env unset or blank', () => {
      delete process.env.PUBLIC_TRANSFER_URL;
      expect(getPublicTransferOrigin()).toBeNull();
      process.env.PUBLIC_TRANSFER_URL = '';
      expect(getPublicTransferOrigin()).toBeNull();
      process.env.PUBLIC_TRANSFER_URL = '///';
      expect(getPublicTransferOrigin()).toBeNull();
    });

    it('normalizes trailing slash(es)', () => {
      process.env.PUBLIC_TRANSFER_URL = 'https://transfer.example.com///';
      expect(getPublicTransferOrigin()).toBe('https://transfer.example.com');
    });
  });

  describe('buildTransferUrl', () => {
    it('returns path unchanged when env unset (relative passthrough)', () => {
      delete process.env.PUBLIC_TRANSFER_URL;
      expect(buildTransferUrl('/files/d/tok')).toBe('/files/d/tok');
      expect(buildTransferUrl('/transfer/download-zip/1/file/0')).toBe(
        '/transfer/download-zip/1/file/0',
      );
    });

    it('returns path unchanged when env empty', () => {
      process.env.PUBLIC_TRANSFER_URL = '';
      expect(buildTransferUrl('/files/d/tok')).toBe('/files/d/tok');
    });

    it('prefixes origin when env set', () => {
      process.env.PUBLIC_TRANSFER_URL = 'https://transfer.example.com';
      expect(buildTransferUrl('/files/d/tok')).toBe(
        'https://transfer.example.com/files/d/tok',
      );
    });

    it('normalizes trailing slash(es)', () => {
      process.env.PUBLIC_TRANSFER_URL = 'https://transfer.example.com///';
      expect(buildTransferUrl('/files/d/tok')).toBe(
        'https://transfer.example.com/files/d/tok',
      );
    });

    it('prefers explicit nodePublicUrl over PUBLIC_TRANSFER_URL fallback', () => {
      process.env.PUBLIC_TRANSFER_URL = 'https://fallback.example.com';
      expect(
        buildTransferUrl('/files/d/tok', 'https://sg1.dl.example.com///'),
      ).toBe('https://sg1.dl.example.com/files/d/tok');
      expect(buildTransferUrl('/files/d/tok', null)).toBe(
        'https://fallback.example.com/files/d/tok',
      );
    });
  });
});
