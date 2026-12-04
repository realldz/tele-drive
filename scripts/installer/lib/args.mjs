// scripts/installer/lib/args.mjs
// Parse installer CLI flags into a structured, validated object.

import { TOPOLOGIES, normalizeTopology } from './topology.mjs';

const IMAGE_SOURCES = ['ghcr', 'build'];

export const isImageTag = (v) =>
  /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v || '')
    ? null
    : 'must be a valid image tag (letters, digits, . _ -)';

export const isImagePrefix = (v) =>
  /^[a-z0-9][a-z0-9./_-]*$/.test(v || '')
    ? null
    : 'must be a lowercase registry path (registry/owner/repo)';

export function parseArgs(argv) {
  const out = {
    topology: null, scale: null,
    source: 'ghcr', imageTag: null, imagePrefix: null,
    interactive: true, errors: [],
  };
  for (const arg of argv) {
    if (arg === '--build') { out.source = 'build'; continue; }
    if (arg === '--no-build') { out.source = 'ghcr'; continue; }
    if (arg === '--non-interactive') { out.interactive = false; continue; }
    if (arg.startsWith('--source=')) {
      const v = arg.slice('--source='.length);
      if (!IMAGE_SOURCES.includes(v)) out.errors.push(`invalid --source: ${v} (expected ${IMAGE_SOURCES.join('|')})`);
      else out.source = v;
      continue;
    }
    if (arg.startsWith('--image-tag=')) {
      const v = arg.slice('--image-tag='.length);
      const err = isImageTag(v);
      if (err) out.errors.push(`--image-tag: ${err}`);
      else out.imageTag = v;
      continue;
    }
    if (arg.startsWith('--image-prefix=')) {
      const v = arg.slice('--image-prefix='.length);
      const err = isImagePrefix(v);
      if (err) out.errors.push(`--image-prefix: ${err}`);
      else out.imagePrefix = v;
      continue;
    }
    if (arg.startsWith('--topology=')) {
      const raw = arg.slice('--topology='.length);
      const v = normalizeTopology(raw);
      if (!TOPOLOGIES.includes(v)) out.errors.push(`invalid --topology: ${raw} (expected ${TOPOLOGIES.join('|')}|transfer)`);
      else out.topology = v;
      continue;
    }
    if (arg.startsWith('--scale=')) {
      const v = arg.slice('--scale='.length);
      if (!/^\d+$/.test(v) || Number(v) < 1) out.errors.push(`invalid --scale: ${v} (expected integer >= 1)`);
      else out.scale = Number(v);
      continue;
    }
    out.errors.push(`unknown flag: ${arg}`);
  }
  return out;
}
