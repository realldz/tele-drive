// scripts/installer/lib/plan.mjs
// Build the .installer-plan.json object consumed by install.sh.

import { normalizeTopology, resolveTopology } from './topology.mjs';

export function buildPlan({ topology, scale, source, imageTag, imagePrefix, envFilesWritten, externalDb, dbHost }) {
  const canonical = normalizeTopology(topology);
  const resolved = resolveTopology(canonical, scale);
  const imageSource = source === 'build' ? 'build' : 'ghcr';
  const overlayFile = imageSource === 'ghcr' ? resolved.ghcrOverlay : '';
  return {
    composeFile: resolved.composeFile,
    overlayFile,
    role: resolved.role,
    imageSource,
    build: imageSource === 'build',
    imageTag: imageTag ?? '',
    imagePrefix: imagePrefix ?? '',
    scaleTransfer: canonical === 'scale' ? resolved.scale : null,
    needCerts: resolved.needCerts,
    envFile: canonical === 'mono' || canonical === 'scale' ? '' : resolved.envFiles[0],
    externalDb: Boolean(externalDb),
    dbHost: dbHost ?? '',
    envFilesWritten: envFilesWritten ?? [],
  };
}
