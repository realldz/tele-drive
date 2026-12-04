export function getPublicTransferOrigin(): string | null {
  const base = process.env.PUBLIC_TRANSFER_URL;
  if (!base) return null;
  const normalized = base.trim().replace(/\/+$/, '');
  return normalized || null;
}

/**
 * Builds a client-facing data-plane URL.
 *
 * Precedence:
 *  1. `nodePublicUrl` from the scheduled/sticky TransferNode (when non-empty)
 *  2. `PUBLIC_TRANSFER_URL` fallback origin (when set)
 *  3. Relative `path` (same-origin local proxy / single-host setup)
 */
export function buildTransferUrl(
  path: string,
  nodePublicUrl?: string | null,
): string {
  const nodeOrigin = nodePublicUrl?.trim().replace(/\/+$/, '') || null;
  const origin = nodeOrigin ?? getPublicTransferOrigin();
  if (!origin) return path;
  return `${origin}${path}`;
}
