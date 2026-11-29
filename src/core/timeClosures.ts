// Derived closures from the Claude history (D44).
//
// An Esc or a dead process emit no event: the `working` span would stay open. The
// leader window appends the closure to time\derived\<session_id>.jsonl (never to the
// reporter's file: Node cannot take its lock), with the real time according to the transcript.

import * as fs from 'fs';
import * as path from 'path';
import { processGone } from './derive';
import { INTERRUPTIBLE, isTranscriptPath } from './transcript';
import { LivenessSnapshot, SessionRecord } from './types';

export type ClosureReason = 'interrupted' | 'dead';

export interface DerivedClosure {
  v: 1;
  at: string;
  state: 'idle' | 'ended';
  reason: ClosureReason;
  derived: true;
  /** Session `updatedAt` the closure corresponds to: written once for each. */
  updatedAt: string;
}

/**
 * Time of the closure for a dead process: the transcript's last modification, clamped between
 * `updatedAt` (the session was alive at its last event) and `deadSince`. Without a transcript, `deadSince`.
 */
export function deadClosureMs(updatedAtMs: number, deadSinceMs: number, transcriptMtimeMs: number | null): number {
  const upper = Math.max(updatedAtMs, deadSinceMs);
  if (transcriptMtimeMs === null || Number.isNaN(transcriptMtimeMs)) return upper;
  return Math.min(upper, Math.max(updatedAtMs, transcriptMtimeMs));
}

export interface ClosureInput {
  records: readonly SessionRecord[];
  liveness: LivenessSnapshot | null;
  /** Detected interruptions (D33) with the time of their mark. */
  marks: ReadonlyMap<string, number>;
  transcriptMtime: (file: string) => Promise<number | null>;
}

/** Closures that correspond to the current state, ignoring what was already written. */
export async function pendingClosures(input: ClosureInput): Promise<Map<string, DerivedClosure[]>> {
  const out = new Map<string, DerivedClosure[]>();
  const add = (sid: string, c: DerivedClosure) => out.set(sid, [...(out.get(sid) ?? []), c]);
  for (const r of input.records) {
    const mark = input.marks.get(r.sessionId);
    if (mark !== undefined && INTERRUPTIBLE.has(r.state)) {
      add(r.sessionId, {
        v: 1, at: new Date(mark).toISOString(), state: 'idle', reason: 'interrupted', derived: true, updatedAt: r.updatedAt,
      });
    }
    if (r.state !== 'ended' && r.host.claudePid !== null && processGone(r, input.liveness)) {
      const e = input.liveness!.sessions[r.sessionId];
      let deadSince = Date.parse(e.deadSince ?? input.liveness!.checkedAt);
      if (Number.isNaN(deadSince)) deadSince = r.updatedAtMs;
      const mtime = isTranscriptPath(r.transcriptPath) ? await input.transcriptMtime(r.transcriptPath) : null;
      add(r.sessionId, {
        v: 1,
        at: new Date(deadClosureMs(r.updatedAtMs, deadSince, mtime)).toISOString(),
        state: 'ended',
        reason: 'dead',
        derived: true,
        updatedAt: r.updatedAt,
      });
    }
  }
  return out;
}

const keyOf = (c: { reason: unknown; updatedAt: unknown }) => `${c.reason}|${c.updatedAt}`;

async function mtimeOf(file: string): Promise<number | null> {
  try {
    return (await fs.promises.stat(file)).mtimeMs;
  } catch {
    return null;
  }
}

/** Writes each closure only once per `updatedAt` (reads the file before appending). */
export class ClosureWriter {
  /** Keys already written, per session (loaded from the file the first time). */
  private known = new Map<string, Set<string>>();

  constructor(
    private readonly dir: string,
    private readonly transcriptMtime: (file: string) => Promise<number | null> = mtimeOf,
  ) {}

  /** Returns how many lines it appended. */
  async run(records: readonly SessionRecord[], liveness: LivenessSnapshot | null, marks: ReadonlyMap<string, number>): Promise<number> {
    const pending = await pendingClosures({ records, liveness, marks, transcriptMtime: this.transcriptMtime });
    let n = 0;
    for (const [sid, closures] of pending) {
      const known = await this.load(sid);
      const fresh = closures.filter((c) => !known.has(keyOf(c)));
      if (!fresh.length) continue;
      await fs.promises.mkdir(this.dir, { recursive: true });
      await fs.promises.appendFile(this.file(sid), fresh.map((c) => JSON.stringify(c) + '\n').join(''), 'utf8');
      for (const c of fresh) known.add(keyOf(c));
      n += fresh.length;
    }
    const live = new Set(records.map((r) => r.sessionId));
    for (const sid of this.known.keys()) if (!live.has(sid)) this.known.delete(sid);
    return n;
  }

  private file(sid: string): string {
    return path.join(this.dir, `${sid}.jsonl`);
  }

  private async load(sid: string): Promise<Set<string>> {
    let set = this.known.get(sid);
    if (set) return set;
    set = new Set();
    try {
      for (const line of (await fs.promises.readFile(this.file(sid), 'utf8')).split('\n')) {
        if (!line.trim()) continue;
        try {
          set.add(keyOf(JSON.parse(line)));
        } catch {
          // Truncated line: ignored.
        }
      }
    } catch {
      // No file yet.
    }
    this.known.set(sid, set);
    return set;
  }
}
