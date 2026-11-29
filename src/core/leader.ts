// Leader window election with state\liveness.lock (D22).
//
// The lock is a file created with `wx` that holds the owner's PID; the owner renews it
// (mtime) every cycle. Another window replaces it if the owner no longer exists or if the
// lock was not renewed within `staleMs`. A race while replacing it can produce two leaders
// for one cycle: harmless (they write the same result) and fixed on the next one, because
// each re-reads the owner before acting.

import * as fs from 'fs';
import * as path from 'path';
import { processExists } from './processes';

export interface LeaderLockOptions {
  file: string;
  pid?: number;
  staleMs?: number;
  exists?: (pid: number) => boolean;
  now?: () => number;
}

export class LeaderLock {
  private readonly pid: number;
  private readonly staleMs: number;
  private readonly exists: (pid: number) => boolean;
  private readonly now: () => number;

  constructor(private readonly opts: LeaderLockOptions) {
    this.pid = opts.pid ?? process.pid;
    this.staleMs = opts.staleMs ?? 2 * 60_000;
    this.exists = opts.exists ?? processExists;
    this.now = opts.now ?? Date.now;
  }

  /** Tries to become (or remain) leader. If it is, renews the lock. */
  async acquire(): Promise<boolean> {
    if (await this.tryCreate()) return true;
    const owner = await this.readOwner();
    if (owner === undefined) return this.tryCreate(); // Vanished in between.
    if (owner === 'busy') return false;
    if (owner.pid === this.pid) {
      await this.touch();
      return true;
    }
    // Without a readable PID (just created, still empty) only the age counts.
    const abandoned =
      (owner.pid !== null && !this.exists(owner.pid)) || this.now() - owner.mtimeMs > this.staleMs;
    if (!abandoned) return false;
    await fs.promises.rm(this.opts.file, { force: true });
    return this.tryCreate();
  }

  /** Releases the lock only if it is ours. Synchronous so it can be called in deactivate. */
  releaseSync(): void {
    try {
      const pid = Number.parseInt(fs.readFileSync(this.opts.file, 'utf8').trim(), 10);
      if (pid === this.pid) fs.rmSync(this.opts.file, { force: true });
    } catch {
      // Does not exist or is unreadable: nothing to release.
    }
  }

  private async tryCreate(): Promise<boolean> {
    try {
      await fs.promises.mkdir(path.dirname(this.opts.file), { recursive: true });
      await fs.promises.writeFile(this.opts.file, String(this.pid), { flag: 'wx' });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
  }

  private async readOwner(): Promise<{ pid: number | null; mtimeMs: number } | 'busy' | undefined> {
    try {
      const [text, st] = await Promise.all([
        fs.promises.readFile(this.opts.file, 'utf8'),
        fs.promises.stat(this.opts.file),
      ]);
      const pid = Number.parseInt(text.trim(), 10);
      return { pid: Number.isInteger(pid) && pid > 0 ? pid : null, mtimeMs: st.mtimeMs };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      // Locked or unreadable: treated as someone else's lock, still valid.
      return 'busy';
    }
  }

  private async touch(): Promise<void> {
    const t = new Date(this.now());
    try {
      await fs.promises.utimes(this.opts.file, t, t);
    } catch {
      // If it fails, another window could take it after staleMs: acceptable.
    }
  }
}
