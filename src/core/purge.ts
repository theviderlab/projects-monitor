// Purge of finished sessions and orphan files (architecture.md 4.3).
// Run by the leader window on each check cycle (D22); `dismissSession` and
// `clearEnded` use `deleteSession` directly.

import * as fs from 'fs';
import * as path from 'path';
import { endedAtMs } from './derive';
import { MonitorPaths } from './paths';
import { parseSession, readFileWithRetry } from './sessions';
import { LivenessSnapshot, SessionRecord } from './types';

/** Minimum age of an orphan file before deleting it: avoids races with a session that is just starting. */
export const ORPHAN_MIN_AGE_MS = 10 * 60_000;

/** Sessions finished more than `retentionMs` ago. */
export function purgeCandidates(
  records: readonly SessionRecord[],
  liveness: LivenessSnapshot | null,
  nowMs: number,
  retentionMs: number,
): SessionRecord[] {
  return records.filter((r) => {
    const t = endedAtMs(r, liveness, nowMs);
    return t !== null && nowMs - t > retentionMs;
  });
}

async function rmQuiet(file: string): Promise<void> {
  try {
    await fs.promises.rm(file, { force: true });
  } catch {
    // Locked (e.g. the .lock held by a reporter): retried on the next cycle.
  }
}

async function list(dir: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(dir);
  } catch {
    return [];
  }
}

/**
 * Deletes a session's file and everything associated (lock, dedupe, snooze, D52 mark). If
 * `expectedUpdatedAt` is passed, the file is re-read before deleting and the delete is aborted if it
 * changed: a `resume` or a late event may have rewritten it since the last read. Returns whether it deleted.
 */
export async function deleteSession(paths: MonitorPaths, sessionId: string, expectedUpdatedAt?: string): Promise<boolean> {
  const file = path.join(paths.sessions, `${sessionId}.json`);
  if (expectedUpdatedAt !== undefined) {
    let current: SessionRecord | null = null;
    try {
      current = parseSession(await readFileWithRetry(file), sessionId);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    if (current && current.updatedAt !== expectedUpdatedAt) return false;
  }
  try {
    await fs.promises.rm(file, { force: true });
  } catch {
    return false;
  }
  await rmQuiet(path.join(paths.sessions, `${sessionId}.lock`));
  await rmQuiet(path.join(paths.snoozed, sessionId));
  await rmQuiet(path.join(paths.answered, sessionId));
  const prefix = `${sessionId}.`;
  for (const f of await list(paths.notified)) {
    if (f.startsWith(prefix)) await rmQuiet(path.join(paths.notified, f));
  }
  return true;
}

async function olderThan(file: string, nowMs: number, ageMs: number): Promise<boolean> {
  try {
    return nowMs - (await fs.promises.stat(file)).mtimeMs > ageMs;
  } catch {
    return false;
  }
}

/**
 * Deletes what was left without a session: `.lock` and `.tmp` in `sessions\`, and the marks in
 * `notified\`, `snoozed\` and `answered\` of sessions that no longer exist. Only files older than
 * `minAgeMs`.
 */
export async function cleanOrphans(paths: MonitorPaths, nowMs: number, minAgeMs = ORPHAN_MIN_AGE_MS): Promise<number> {
  const names = await list(paths.sessions);
  const live = new Set(names.filter((n) => n.toLowerCase().endsWith('.json')).map((n) => n.slice(0, -'.json'.length)));
  const orphans: string[] = [];
  for (const n of names) {
    const lower = n.toLowerCase();
    if (lower.endsWith('.lock') && !live.has(n.slice(0, -'.lock'.length))) orphans.push(path.join(paths.sessions, n));
    else if (lower.endsWith('.tmp')) orphans.push(path.join(paths.sessions, n));
  }
  for (const n of await list(paths.notified)) {
    const dot = n.lastIndexOf('.');
    if (dot > 0 && !live.has(n.slice(0, dot))) orphans.push(path.join(paths.notified, n));
  }
  for (const dir of [paths.snoozed, paths.answered]) {
    for (const n of await list(dir)) {
      // The atomic write temp files are `<id>.<pid>.<n>.tmp`.
      const id = n.toLowerCase().endsWith('.tmp') ? n.split('.')[0] : n;
      if (!live.has(id)) orphans.push(path.join(dir, n));
    }
  }
  let removed = 0;
  for (const f of orphans) {
    if (!(await olderThan(f, nowMs, minAgeMs))) continue;
    await rmQuiet(f);
    removed++;
  }
  return removed;
}
