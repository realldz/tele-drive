// scripts/installer/test/secrets.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generateRedisPassword,
  ensureRedisPassword,
  generateBootstrapToken,
  ensureBootstrapToken,
} from '../lib/secrets.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

test('generateRedisPassword is alphanumeric and correct length', () => {
  const pw = generateRedisPassword(40);
  assert.equal(pw.length, 40);
  assert.match(pw, /^[A-Za-z0-9]+$/);
});

test('generateRedisPassword is random across calls', () => {
  assert.notEqual(generateRedisPassword(40), generateRedisPassword(40));
});

test('ensureRedisPassword keeps an existing value', () => {
  assert.equal(ensureRedisPassword('keepme'), 'keepme');
});

test('ensureRedisPassword generates when missing or empty', () => {
  assert.match(ensureRedisPassword(undefined), /^[A-Za-z0-9]{40}$/);
  assert.match(ensureRedisPassword(''), /^[A-Za-z0-9]{40}$/);
});

test('generateBootstrapToken / ensureBootstrapToken produces tdn_<48-hex> and preserves existing', () => {
  const tok = generateBootstrapToken();
  assert.match(tok, /^tdn_[0-9a-f]{48}$/);
  assert.equal(ensureBootstrapToken('tdn_custom12345'), 'tdn_custom12345');
  assert.match(ensureBootstrapToken(''), /^tdn_[0-9a-f]{48}$/);
  assert.match(ensureBootstrapToken(undefined), /^tdn_[0-9a-f]{48}$/);
});

test('standalone transfer-node installer writes ONLY .env.transfer (no backend/.env)', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'tele-drive-transfer-'));

  try {
    writeFileSync(
      join(workDir, '.env.transfer'),
      [
        'CORE_TUNNEL_URL=wss://app.example.com/api/v1/internal/node-tunnel',
        'NODE_TOKEN=tdn_0123456789abcdef0123456789abcdef0123456789abcdef',
        'TRANSFER_DOMAIN=sg1.dl.example.com',
        'TELEGRAM_API_ID=12345678',
        'TELEGRAM_API_HASH=abcdef0123456789abcdef0123456789',
        '',
      ].join('\n'),
    );

    const result = spawnSync(
      process.execPath,
      [join(TEST_DIR, '..', 'index.mjs'), '--topology=transfer', '--non-interactive'],
      { cwd: workDir, encoding: 'utf8' },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(workDir, 'backend', '.env')), false);
    const plan = JSON.parse(readFileSync(join(workDir, '.installer-plan.json'), 'utf8'));
    assert.deepEqual(plan.envFilesWritten, ['.env.transfer']);
    assert.equal(plan.needCerts, false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('db installer keeps the Postgres password out of stdout and the plan', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'tele-drive-installer-'));
  const password = 'NeverPrintThisPostgresPassword123';

  try {
    writeFileSync(
      join(workDir, '.env.db'),
      [
        'DB_PRIVATE_IP=10.0.0.9',
        'DB_PORT=5432',
        'POSTGRES_USER=tele_drive',
        'POSTGRES_DB=tele_drive',
        `POSTGRES_PASSWORD=${password}`,
        '',
      ].join('\n'),
    );

    const result = spawnSync(
      process.execPath,
      [join(TEST_DIR, '..', 'index.mjs'), '--topology=db', '--non-interactive'],
      { cwd: workDir, encoding: 'utf8' },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, new RegExp(password));
    assert.match(
      result.stdout,
      /POSTGRES_PASSWORD=<the value in \.env\.db on this host>/,
    );
    assert.match(readFileSync(join(workDir, '.env.db'), 'utf8'), new RegExp(password));
    assert.doesNotMatch(
      readFileSync(join(workDir, '.installer-plan.json'), 'utf8'),
      new RegExp(password),
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
