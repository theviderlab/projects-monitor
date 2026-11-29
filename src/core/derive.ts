// Derived states (architecture.md 3.1, 3.2, 4.3) and urgency ordering.

import type { RegistryEntry } from './navigation';
import { DisplayState, LivenessSnapshot, SessionRecord, SessionView } from './types';

export const IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export interface DeriveContext {
  nowMs: number;
  staleMinutes: number;
  liveness: LivenessSnapshot | null;
  /** Sessions whose transcript shows an interruption after `updatedAt` (architecture.md 3.3, rule 6). */
  interrupted?: ReadonlySet<string>;
  /**
   * Last focus loss of each window (`focusLostAt` from the registry, D52), in ms. A
   * session in `needs_*` whose window lost focus after `updatedAt` was probably
   * already answered.
   */
  focusLostAtMs?: ReadonlyMap<string, number>;
  /**
   * Windows focused now → since when they have focus (`focusChangedAt`, D52), in ms.
   * A request that arrives at a window that already had focus is born "probably answered".
   */
  focusedSinceMs?: ReadonlyMap<string, number>;
  /**
   * Persistent "probably answered" marks (`state\answered\`, D52):
   * `sessionId` → `updatedAt` of the marked block.
   */
  answered?: ReadonlyMap<string, string>;
}

/** `focusLostAt` of the registry entries that have it (D52). */
export function focusLostAtMs(entries: Iterable<RegistryEntry>): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of entries) if (e.focusLostAtMs !== undefined) out.set(e.windowId, e.focusLostAtMs);
  return out;
}

/** Registry windows focused now → `focusChangedAt` (D52). */
export function focusedSinceMs(entries: Iterable<RegistryEntry>): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of entries) if (e.focused === true && e.focusChangedAtMs !== undefined) out.set(e.windowId, e.focusChangedAtMs);
  return out;
}

const ANSWERABLE: ReadonlySet<DisplayState> = new Set(['needs_permission', 'needs_answer']);

/**
 * D52: did the session's window have focus when the request arrived, or lose it afterwards?
 * If it was in front of you or you left it, you saw it. Gaining focus after the request does not count.
 * Without `windowId` (external CLI) or without a registry entry (window closed or remote), no.
 * Once it holds, the mark in `state\answered\` keeps it until the next
 * event, even if the registry changes (window reload or close, or focus loss).
 */
export function probablyAnswered(
  rec: SessionRecord,
  focusLostAtMs: ReadonlyMap<string, number> | undefined,
  answered?: ReadonlyMap<string, string>,
  focusedSinceMs?: ReadonlyMap<string, number>,
): boolean {
  if (!ANSWERABLE.has(rec.state)) return false;
  if (answered?.get(rec.sessionId) === rec.updatedAt) return true;
  const w = rec.host.windowId;
  if (!w) return false;
  const lost = focusLostAtMs?.get(w);
  if (lost !== undefined && lost > rec.updatedAtMs) return true;
  const since = focusedSinceMs?.get(w);
  return since !== undefined && since <= rec.updatedAtMs;
}

const STALE_CANDIDATES: ReadonlySet<DisplayState> = new Set(['working', 'needs_permission', 'needs_answer']);

/** Does the last process check say this session's process died? */
export function processGone(rec: SessionRecord, liveness: LivenessSnapshot | null): boolean {
  const entry = liveness?.sessions[rec.sessionId];
  // If the checked PID is not the current one (resume with another process), there is no data:
  // wait for the next cycle (architecture.md 4.3).
  return !!entry && entry.claudePid === rec.host.claudePid && !entry.alive;
}

export function deriveView(rec: SessionRecord, ctx: DeriveContext): SessionView {
  if (rec.state === 'ended') return { record: rec, state: 'ended', derived: null };
  if (rec.host.claudePid !== null && processGone(rec, ctx.liveness)) {
    return { record: rec, state: 'ended', derived: 'process_gone' };
  }
  const age = ctx.nowMs - rec.updatedAtMs;
  if (rec.host.claudePid === null && rec.state === 'idle' && age > IDLE_TIMEOUT_MS) {
    return { record: rec, state: 'ended', derived: 'idle_timeout' };
  }
  if (STALE_CANDIDATES.has(rec.state) && ctx.interrupted?.has(rec.sessionId)) {
    return { record: rec, state: 'idle', derived: 'interrupted' };
  }
  if (STALE_CANDIDATES.has(rec.state) && age > ctx.staleMinutes * 60_000) {
    return { record: rec, state: 'stale', derived: 'stale' };
  }
  // Counts as `working` everywhere (alert, status bar, ordering); the tree
  // tells it apart with the yellow bell (D52).
  if (probablyAnswered(rec, ctx.focusLostAtMs, ctx.answered, ctx.focusedSinceMs)) {
    return { record: rec, state: 'working', derived: 'answered' };
  }
  return { record: rec, state: rec.state, derived: null };
}

/** Urgency from architecture.md 3.1: lower is more urgent. */
export const URGENCY: Readonly<Record<DisplayState, number>> = {
  needs_permission: 1,
  needs_answer: 2,
  error: 3,
  stale: 3,
  working: 4,
  idle: 5,
  ended: 6,
};

/**
 * Within `working`, "probably answered" (D52) goes first: it is a request that may still
 * be unattended, less certain than a pure `working` (D54).
 */
function answeredFirst(v: SessionView): number {
  return v.derived === 'answered' ? 0 : 1;
}

/**
 * By urgency and, within each group, by `updatedAt` descending (architecture.md 3.1). In `working`,
 * the "probably answered" ones first (D54).
 */
export function compareByUrgency(a: SessionView, b: SessionView): number {
  return (
    URGENCY[a.state] - URGENCY[b.state] ||
    answeredFirst(a) - answeredFirst(b) ||
    b.record.updatedAtMs - a.record.updatedAtMs ||
    a.record.sessionId.localeCompare(b.record.sessionId)
  );
}

export function sortByUrgency(views: readonly SessionView[]): SessionView[] {
  return [...views].sort(compareByUrgency);
}

/** The most urgent session, not counting `ended` (project icon, architecture.md 7.3). */
export function mostUrgent(views: readonly SessionView[]): SessionView | null {
  const live = views.filter((v) => v.state !== 'ended');
  return live.length ? sortByUrgency(live)[0] : null;
}

/**
 * Moment since which a session counts as finished (basis for retention, architecture.md 4.3), or
 * `null` if it is not: `SessionEnd` → `updatedAt`; dead process → first check
 * that saw it dead (`deadSince`, or `checkedAt` if missing); no PID and `idle` for 24 h →
 * `updatedAt` + 24 h.
 */
export function endedAtMs(rec: SessionRecord, liveness: LivenessSnapshot | null, nowMs: number): number | null {
  if (rec.state === 'ended') return rec.updatedAtMs;
  if (rec.host.claudePid !== null && processGone(rec, liveness)) {
    const e = liveness!.sessions[rec.sessionId];
    const t = Date.parse(e.deadSince ?? liveness!.checkedAt);
    return Number.isNaN(t) ? nowMs : t;
  }
  if (rec.host.claudePid === null && rec.state === 'idle' && nowMs - rec.updatedAtMs > IDLE_TIMEOUT_MS) {
    return rec.updatedAtMs + IDLE_TIMEOUT_MS;
  }
  return null;
}

export function isNeedsYou(state: DisplayState): boolean {
  return state === 'needs_permission' || state === 'needs_answer';
}

export interface StateCounts {
  needsYou: number;
  problem: number; // error + stale
  working: number;
  idle: number;
  ended: number;
}

export function countStates(views: readonly SessionView[]): StateCounts {
  const c: StateCounts = { needsYou: 0, problem: 0, working: 0, idle: 0, ended: 0 };
  for (const v of views) {
    if (isNeedsYou(v.state)) c.needsYou++;
    else if (v.state === 'error' || v.state === 'stale') c.problem++;
    else if (v.state === 'working') c.working++;
    else if (v.state === 'idle') c.idle++;
    else c.ended++;
  }
  return c;
}
