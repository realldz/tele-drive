// scripts/installer/test/topology.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOPOLOGIES, normalizeTopology, resolveTopology } from '../lib/topology.mjs';

test('TOPOLOGIES lists all five canonical topologies', () => {
  assert.deepEqual(TOPOLOGIES, ['mono', 'scale', 'core', 'go', 'db']);
});

test('normalizeTopology aliases transfer to go', () => {
  assert.equal(normalizeTopology('transfer'), 'go');
  assert.equal(normalizeTopology('go'), 'go');
  assert.equal(normalizeTopology('core'), 'core');
});

test('mono maps to docker-compose.yml, scale 1, needCerts false', () => {
  const r = resolveTopology('mono');
  assert.equal(r.composeFile, 'docker-compose.yml');
  assert.equal(r.scale, 1);
  assert.equal(r.role, 'mono');
  assert.equal(r.needCerts, false);
  assert.deepEqual(r.envFiles, ['.env']);
});

test('scale carries the scale count and same compose file', () => {
  const r = resolveTopology('scale', 3);
  assert.equal(r.composeFile, 'docker-compose.yml');
  assert.equal(r.scale, 3);
  assert.equal(r.role, 'mono');
  assert.equal(r.needCerts, false);
});

test('scale defaults to 1 when count omitted', () => {
  assert.equal(resolveTopology('scale').scale, 1);
});

test('core maps to docker-compose.core.yml + .env.core with needCerts false', () => {
  const r = resolveTopology('core');
  assert.equal(r.composeFile, 'docker-compose.core.yml');
  assert.equal(r.role, 'core');
  assert.equal(r.needCerts, false);
  assert.deepEqual(r.envFiles, ['.env.core']);
});

test('go (and transfer alias) maps to docker-compose.transfer.yml + .env.transfer with needCerts false', () => {
  for (const name of ['go', 'transfer']) {
    const r = resolveTopology(name);
    assert.equal(r.composeFile, 'docker-compose.transfer.yml');
    assert.equal(r.role, 'go');
    assert.equal(r.needCerts, false);
    assert.deepEqual(r.envFiles, ['.env.transfer']);
  }
});

test('db maps to docker-compose.db.yml + .env.db, no overlay, no certs', () => {
  const r = resolveTopology('db');
  assert.equal(r.composeFile, 'docker-compose.db.yml');
  assert.equal(r.role, 'db');
  assert.equal(r.ghcrOverlay, '');
  assert.equal(r.needCerts, false);
  assert.equal(r.scale, 1);
  assert.deepEqual(r.envFiles, ['.env.db']);
});

test('unknown topology throws', () => {
  assert.throws(() => resolveTopology('bogus'));
});
