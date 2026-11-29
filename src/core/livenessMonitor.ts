// Process check cycle (architecture.md 4.3, D22). Only the leader window acts.

import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomic } from './atomic';
import { LeaderLock } from './leader';
import { buildSnapshot, parseLiveness, sessionsToCheck, WindowEntry } from './liveness';
import { MonitorPaths } from './paths';
import { processExists, processStartTimes } from './processes';
import { cleanOrphans, deleteSession, purgeCandidates } from './purge';
import { recoverAbandoned } from './focusClock';
import { ClosureWriter } from './timeClosures';
import { purgeTimeLogs } from './timeRetention';
import { LivenessSnapshot, SessionRecord } from './types';

export interface LivenessMonitorOptions {
  paths: MonitorPaths;
  /** Current sessions (from the store). */
  records: () => readonly SessionRecord[];
  /** This window's `windowId`: its registry entry is never deleted. */
  ownWindowId: string;
  /** Minutes a finished session is kept before deleting it (architecture.md 4.3). */
  retentionMinutes: () => number;
  /** Called if the purge deleted any session. */
  onPurged?: () => void;
  /** Time tracking: derived closures (D44), abandoned focus spans (D46) and retention (D49). */
  time?: {
    /** Interruptions detected by the store, with the time of the mark. */
    marks: () => ReadonlyMap<string, number>;
    retentionDays: () => number;
  };
  now?: () => number;
  intervalMs?: number;
  leader?: LeaderLock;
  exists?: (pid: number) => boolean;
  startTimes?: (pids: readonly number[]) => Promise<ReadonlyMap<number, number> | null>;
}

export async function readWindowEntries(dir: string): Promise<WindowEntry[]> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return [];
  }
  const out: WindowEntry[] = [];
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.json')) continue;
    const windowId = name.slice(0, -'.json'.length);
    let pid: number | null = null;
    try {
      const o = JSON.parse(await fs.promises.readFile(path.join(dir, name), 'utf8'));
      if (Number.isInteger(o?.pid) && o.pid > 0) pid = o.pid;
    } catch {
      continue; // Unreadable or half-written: checked on the next cycle.
    }
    out.push({ windowId, pid });
  }
  return out;
}

export class LivenessMonitor {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;
  private readonly leader: LeaderLock;
  private readonly exists: (pid: number) => boolean;
  private readonly startTimes: (pids: readonly number[]) => Promise<ReadonlyMap<number, number> | null>;
  private _isLeader = false;
  private closures: ClosureWriter | undefined;

  constructor(private readonly opts: LivenessMonitorOptions) {
    this.leader = opts.leader ?? new LeaderLock({ file: opts.paths.livenessLock });
    this.exists = opts.exists ?? processExists;
    this.startTimes = opts.startTimes ?? ((pids) => processStartTimes(pids));
  }

  get isLeader(): boolean {
    return this._isLeader;
  }

  start(): void {
    void this.runCycle();
    this.timer = setInterval(() => void this.runCycle(), this.opts.intervalMs ?? 60_000);
  }

  /** One full cycle; calls while another one is running are ignored. */
  runCycle(): Promise<void> {
    if (!this.running) {
      this.running = this.cycle()
        .catch(() => {
          // A failed cycle is retried on the next tick.
        })
        .finally(() => {
          this.running = null;
        });
    }
    return this.running;
  }

  private async cycle(): Promise<void> {
    this._isLeader = await this.leader.acquire();
    if (!this._isLeader) return;

    const records = this.opts.records();
    const windows = await readWindowEntries(this.opts.paths.windows);
    const toTime = sessionsToCheck(records).filter(
      (r) => r.host.claudeStartedAt !== null && this.exists(r.host.claudePid!),
    );
    const startTimes = toTime.length ? await this.startTimes(toTime.map((r) => r.host.claudePid!)) : new Map();

    const nowMs = (this.opts.now ?? Date.now)();
    const snap = buildSnapshot({
      sessions: records,
      windows,
      exists: this.exists,
      startTimes,
      checkedAt: new Date(nowMs).toISOString(),
      previous: await this.readPrevious(),
    });
    await writeFileAtomic(this.opts.paths.liveness, JSON.stringify(snap, null, 2));

    for (const [windowId, w] of Object.entries(snap.windows)) {
      if (w.alive || windowId === this.opts.ownWindowId) continue;
      await fs.promises.rm(path.join(this.opts.paths.windows, `${windowId}.json`), { force: true });
    }

    // Before the purge: a deleted session would no longer have its closure.
    if (this.opts.time) {
      try {
        await this.timeCycle(records, snap, nowMs);
      } catch {
        // Time tracking does not block the purge; retried on the next cycle.
      }
    }

    // architecture.md 4.3: purge sessions finished more than retentionMinutes ago, and orphans.
    const retentionMs = Math.max(0, this.opts.retentionMinutes()) * 60_000;
    let purged = 0;
    for (const r of purgeCandidates(records, snap, nowMs, retentionMs)) {
      if (await deleteSession(this.opts.paths, r.sessionId, r.updatedAt)) purged++;
    }
    await cleanOrphans(this.opts.paths, nowMs);
    if (purged) this.opts.onPurged?.();
  }

  private async timeCycle(records: readonly SessionRecord[], snap: LivenessSnapshot, nowMs: number): Promise<void> {
    const time = this.opts.time!;
    this.closures ??= new ClosureWriter(this.opts.paths.timeDerived);
    await this.closures.run(records, snap, time.marks());
    await recoverAbandoned(this.opts.paths.timeFocus, (id) => !!snap.windows[id]?.alive, this.opts.ownWindowId, nowMs);
    await purgeTimeLogs(this.opts.paths, nowMs, time.retentionDays());
  }

  private async readPrevious() {
    try {
      return parseLiveness(await fs.promises.readFile(this.opts.paths.liveness, 'utf8'));
    } catch {
      return null;
    }
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.leader.releaseSync();
  }
}
