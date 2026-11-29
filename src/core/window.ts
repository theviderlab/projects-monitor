// Window identity (D21).

import { createHash, randomUUID } from 'crypto';

/**
 * Stable `windowId`: hash of the workspace URI (`workspaceFile` or first folder).
 * VS Code does not open the same workspace in two windows, so it identifies the window and
 * survives reloads. Without a URI (empty window), a random UUID.
 */
export function computeWindowId(workspaceUri: string | null | undefined): string {
  if (!workspaceUri) return randomUUID().replace(/-/g, '');
  return createHash('sha256').update(workspaceUri.toLowerCase(), 'utf8').digest('hex').slice(0, 32);
}
