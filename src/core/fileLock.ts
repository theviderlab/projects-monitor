// Cross-window lock for the shared files in time\ that are rewritten whole
// (manual.json, D47; windows.json, D45): a `.lock` file created with `wx`. A lock older
// than `staleMs` is considered abandoned (the window died holding the lock).

import * as fs from 'fs';
import * as path from 'path';

export const LOCK_STALE_MS = 10_000;

export class FileLockBusyError extends Error {
  constructor(lockFile: string) {
    super(`${path.basename(lockFile)} is busy`);
  }
}

// On Windows, creating a file that another process is deleting gives EPERM: also "busy".
const LOCK_BUSY_CODES = new Set(['EEXIST', 'EPERM', 'EBUSY', 'EACCES']);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs `fn` with the lock held and releases it when done (also if `fn` fails). If it
 * cannot get it within `timeoutMs`, throws `FileLockBusyError`.
 */
export async function withFileLock<T>(
  lockFile: string,
  fn: () => Promise<T>,
  opts: { staleMs?: number; timeoutMs?: number; now?: () => number } = {},
): Promise<T> {
  const staleMs = opts.staleMs ?? LOCK_STALE_MS;
  const timeoutMs = opts.timeoutMs ?? 3000;
  const now = opts.now ?? Date.now;
  const started = Date.now();
  await fs.promises.mkdir(path.dirname(lockFile), { recursive: true });
  for (;;) {
    try {
      await fs.promises.writeFile(lockFile, String(process.pid), { flag: 'wx' });
      break;
    } catch (err) {
      if (!LOCK_BUSY_CODES.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
    }
    try {
      const st = await fs.promises.stat(lockFile);
      if (now() - st.mtimeMs > staleMs) {
        await fs.promises.rm(lockFile, { force: true });
        continue;
      }
    } catch {
      // Released in between: retry.
    }
    if (Date.now() - started > timeoutMs) throw new FileLockBusyError(lockFile);
    await sleep(30 + Math.random() * 40);
  }
  try {
    return await fn();
  } finally {
    await fs.promises.rm(lockFile, { force: true }).catch(() => undefined);
  }
}
