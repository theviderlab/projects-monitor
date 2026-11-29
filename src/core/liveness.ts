// state\liveness.json (D22): tolerant reading and computing the result.

import { LivenessSnapshot, SessionRecord } from './types';

/** Maximum difference between the recorded and the real start time to consider it
 *  the same process (both come from .NET `Process.StartTime`; the margin covers rounding). */
export const START_TIME_TOLERANCE_MS = 1000;

export interface WindowEntry {
  windowId: string;
  pid: number | null;
}

export interface BuildSnapshotInput {
  sessions: readonly SessionRecord[];
  windows: readonly WindowEntry[];
  exists: (pid: number) => boolean;
  /** Start times per PID; `null` if they could not be queried (only existence counts). */
  startTimes: ReadonlyMap<number, number> | null;
  checkedAt: string;
  /** Previous result: keeps `deadSince` across cycles. */
  previous?: LivenessSnapshot | null;
}

/** Sessions to check: not `ended` and with a known PID. */
export function sessionsToCheck(records: readonly SessionRecord[]): SessionRecord[] {
  return records.filter((r) => r.state !== 'ended' && r.host.claudePid !== null);
}

export function buildSnapshot(input: BuildSnapshotInput): LivenessSnapshot {
  const snap: LivenessSnapshot = { checkedAt: input.checkedAt, sessions: {}, windows: {} };
  for (const r of sessionsToCheck(input.sessions)) {
    const pid = r.host.claudePid!;
    let alive = input.exists(pid);
    const started = r.host.claudeStartedAt ? Date.parse(r.host.claudeStartedAt) : NaN;
    const actual = input.startTimes?.get(pid);
    // PID reused by another process (D15): it exists, but started at another time.
    if (alive && actual !== undefined && !Number.isNaN(started) && Math.abs(actual - started) > START_TIME_TOLERANCE_MS) {
      alive = false;
    }
    if (alive) {
      snap.sessions[r.sessionId] = { claudePid: pid, alive };
    } else {
      const prev = input.previous?.sessions[r.sessionId];
      const deadSince = prev && !prev.alive && prev.claudePid === pid ? prev.deadSince ?? input.previous!.checkedAt : input.checkedAt;
      snap.sessions[r.sessionId] = { claudePid: pid, alive, deadSince };
    }
  }
  for (const w of input.windows) {
    snap.windows[w.windowId] = { pid: w.pid, alive: w.pid !== null && input.exists(w.pid) };
  }
  return snap;
}

function entries<T>(v: unknown, map: (e: Record<string, unknown>) => T | null): Record<string, T> {
  const out: Record<string, T> = {};
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, e] of Object.entries(v as Record<string, unknown>)) {
    if (e === null || typeof e !== 'object' || Array.isArray(e)) continue;
    const m = map(e as Record<string, unknown>);
    if (m !== null) out[k] = m;
  }
  return out;
}

const pidOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

export function parseLiveness(text: string): LivenessSnapshot | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.checkedAt !== 'string') return null;
  return {
    checkedAt: o.checkedAt,
    sessions: entries(o.sessions, (e) =>
      typeof e.alive === 'boolean'
        ? {
            claudePid: pidOrNull(e.claudePid),
            alive: e.alive,
            ...(typeof e.deadSince === 'string' ? { deadSince: e.deadSince } : {}),
          }
        : null,
    ),
    windows: entries(o.windows, (e) =>
      typeof e.alive === 'boolean' ? { pid: pidOrNull(e.pid), alive: e.alive } : null,
    ),
  };
}
