// Retention of the automatic time tracking logs (D49). Run by the leader in
// the purge cycle (D32). `manual.json`, `reports.json` and `windows.json` are never purged.

import * as fs from 'fs';
import * as path from 'path';
import { MonitorPaths } from './paths';
import { ORPHAN_MIN_AGE_MS } from './purge';

export const DAY_MS = 24 * 60 * 60_000;

async function list(dir: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(dir);
  } catch {
    return [];
  }
}

/**
 * Deletes the files in `time\claude\`, `time\derived\` and `time\focus\` whose last
 * modification is older than `retentionDays` (`0` = never), the `.open.json` files older than a day
 * (orphans: a live window renews them every 60 s and the leader already closed the recoverable ones) and
 * the `.tmp` files of abandoned atomic writes. Returns how many it deleted.
 */
export async function purgeTimeLogs(paths: MonitorPaths, nowMs: number, retentionDays: number): Promise<number> {
  const retentionMs = retentionDays > 0 ? retentionDays * DAY_MS : Infinity;
  let removed = 0;
  for (const dir of [paths.timeClaude, paths.timeDerived, paths.timeFocus, paths.time]) {
    for (const name of await list(dir)) {
      const lower = name.toLowerCase();
      let maxAge: number;
      if (lower.endsWith('.tmp')) maxAge = ORPHAN_MIN_AGE_MS;
      else if (dir === paths.time) continue; // windows.json, manual.json, reports.json: never.
      else if (lower.endsWith('.open.json')) maxAge = Math.min(DAY_MS, retentionMs);
      else if (lower.endsWith('.jsonl')) maxAge = retentionMs;
      else continue;
      if (maxAge === Infinity) continue;
      const file = path.join(dir, name);
      try {
        const st = await fs.promises.stat(file);
        if (!st.isFile() || nowMs - st.mtimeMs <= maxAge) continue;
        await fs.promises.rm(file, { force: true });
        removed++;
      } catch {
        // Locked or already deleted: retried on the next cycle.
      }
    }
  }
  return removed;
}
