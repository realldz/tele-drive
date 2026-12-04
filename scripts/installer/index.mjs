// scripts/installer/index.mjs
// Wizard entry: collect config → validate → write env files → emit .installer-plan.json.
// Runs inside an ephemeral node:22-alpine container mounted at /repo.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

import { parseArgs } from './lib/args.mjs';
import { fieldsFor, validateValues, deriveValues } from './lib/env-schema.mjs';
import { ensureRedisPassword, ensurePostgresPassword, ensureBootstrapToken } from './lib/secrets.mjs';
import { parseEnv, getValue, renderEnv } from './lib/env-file.mjs';
import { buildPlan } from './lib/plan.mjs';
import { promptTopology, promptScale, promptFields } from './lib/prompts.mjs';

function readFileSafe(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function atomicWrite(path, content) {
  const dir = dirname(path);
  if (dir && dir !== '.' && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
}

function die(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.errors.length) die(`Argument error:\n  ${args.errors.join('\n  ')}`, 2);

  const rl = args.interactive ? createInterface({ input: stdin, output: stdout }) : null;

  let topology = args.topology;
  if (!topology) {
    if (!args.interactive) die('--topology is required in --non-interactive mode', 2);
    topology = await promptTopology(rl);
  }

  let scale = args.scale ?? 1;
  if (topology === 'scale') {
    if (args.scale) scale = args.scale;
    else if (args.interactive) scale = await promptScale(rl);
    else scale = 1;
  }

  const fields = fieldsFor(topology);

  // Seed current values from the files this topology touches.
  const targetFiles = [...new Set(fields.map((f) => f.file))];
  const parsedByFile = Object.fromEntries(
    targetFiles.map((file) => [file, parseEnv(readFileSafe(file))]),
  );
  const currentValues = {};
  for (const f of fields) {
    const v = getValue(parsedByFile[f.file], f.key);
    if (v !== undefined) currentValues[f.key] = v;
  }

  if (args.imageTag !== null) currentValues.TELE_DRIVE_IMAGE_TAG = args.imageTag;
  if (args.imagePrefix !== null) currentValues.TELE_DRIVE_IMAGE_PREFIX = args.imagePrefix;

  let values;
  if (args.interactive) {
    values = await promptFields(rl, fields, currentValues);
  } else {
    values = { ...currentValues };
  }
  if (rl) rl.close();

  // Idempotent secrets.
  const hasField = (key) => fields.some((f) => f.key === key);
  if (hasField('REDIS_PASSWORD')) values.REDIS_PASSWORD = ensureRedisPassword(values.REDIS_PASSWORD);
  if (hasField('LOCAL_NODE_BOOTSTRAP_TOKEN')) {
    values.LOCAL_NODE_BOOTSTRAP_TOKEN = ensureBootstrapToken(values.LOCAL_NODE_BOOTSTRAP_TOKEN);
  }
  if (topology === 'db') values.POSTGRES_PASSWORD = ensurePostgresPassword(values.POSTGRES_PASSWORD);

  // Validate — on failure write NOTHING.
  const errors = validateValues(topology, values);
  if (errors.length) {
    die(`Validation failed — no files written:\n  ${errors.join('\n  ')}`, 1);
  }

  const derived = deriveValues(topology, values);
  const derivedByFile = {};
  for (const d of derived) (derivedByFile[d.file] ??= {})[d.key] = d.value;
  const filesToWrite = [...new Set([...targetFiles, ...derived.map((d) => d.file)])];

  const envFilesWritten = [];
  for (const file of filesToWrite) {
    const updates = {};
    for (const f of fields) {
      if (f.file === file && values[f.key] !== undefined) updates[f.key] = values[f.key];
    }
    Object.assign(updates, derivedByFile[file] ?? {});
    const base = parsedByFile[file] ?? parseEnv(readFileSafe(file));
    const rendered = renderEnv(base, updates);
    atomicWrite(file, rendered);
    envFilesWritten.push(file);
  }

  const plan = buildPlan({
    topology, scale,
    source: args.source,
    imageTag: values.TELE_DRIVE_IMAGE_TAG ?? args.imageTag ?? '',
    imagePrefix: values.TELE_DRIVE_IMAGE_PREFIX ?? args.imagePrefix ?? '',
    envFilesWritten,
    externalDb: topology === 'core' && Boolean(values.DB_HOST),
    dbHost: topology === 'db' ? (values.DB_PRIVATE_IP ?? '') : (values.DB_HOST ?? ''),
  });
  atomicWrite('.installer-plan.json', JSON.stringify(plan, null, 2) + '\n');

  console.log(`\nWrote: ${envFilesWritten.join(', ')}, .installer-plan.json`);

  if (topology === 'db') {
    console.log('\n[image] db host runs postgres:16-alpine only — no Tele-Drive image is built or pulled.');
  } else if (args.source === 'ghcr') {
    console.log(`\n[image] Pulling prebuilt images (${plan.imagePrefix || 'ghcr.io/realldz/tele-drive'}:*) tag=${plan.imageTag || 'latest'}.`);
    console.log('  Pin releases via --image-tag; swap registry via --image-prefix (forks).');
  } else {
    console.log('\n[image] Building all images on this host (--build). No GHCR pull.');
  }

  if (topology === 'core') {
    console.log('\n[core] Pure Control Plane configured (no shared NFS, Redis port, or gRPC certs required).');
    console.log('  After booting Core, open Admin -> Transfer Nodes (/admin/nodes) to create NODE_TOKENs for 1..N Transfer Node VPS hosts.');
  }
  if (topology === 'go') {
    console.log('\n[transfer-node] Standalone Transfer Node configured (.env.transfer only).');
    console.log('  Dials outbound via CORE_TUNNEL_URL with NODE_TOKEN and pulls secrets/bot pool dynamically from Core.');
  }
  if (topology === 'scale') {
    console.log(`\n[scale] Booting ${scale} local backend-transfer replicas connected over ws://backend-core:3001/v1/internal/node-tunnel.`);
  }
  if (topology === 'db') {
    const dbPort = values.DB_PORT || '5432';
    const dbUser = values.POSTGRES_USER || 'tele_drive';
    const dbName = values.POSTGRES_DB || 'tele_drive';
    console.log('\n[db] Postgres only on this host — no backend, no Redis, no gRPC certs.');
    console.log('  On the CONTROL-PLANE host, put this in .env.core (or rerun the wizard with --topology=core):');
    console.log(`    DB_HOST=${values.DB_PRIVATE_IP ?? ''}`);
    console.log(`    DB_PORT=${dbPort}`);
    console.log(`    POSTGRES_USER=${dbUser}`);
    console.log(`    POSTGRES_DB=${dbName}`);
    console.log('    POSTGRES_PASSWORD=<the value in .env.db on this host>');
    console.log('  Transfer that value to the control-plane host through a secure channel; it is never printed.');
    console.log('  Deploy core WITH -f docker-compose.core.extdb.yml so it never starts a local Postgres.');
    console.log(`  Firewall ${dbPort} on this host to the CORE host only.`);
  }
  if (topology === 'core' && values.DB_HOST) {
    console.log(`\n[db] External Postgres at ${values.DB_HOST}:${values.DB_PORT || '5432'} — deploy core with -f docker-compose.core.extdb.yml.`);
  }
}

main().catch((err) => die(`Installer error: ${err.message}`, 1));
