// Manual time (D47): model of time\manual.json, lock, time parsing, validation
// and editing. No `vscode` (D26); the integration is in src/timerCommands.ts.
//
// Every write goes through `updateManual`: it takes manual.lock with `wx`, re-reads, applies the
// change to what it just read, writes with tmp + rename and releases the lock. That way two
// windows do not overwrite each other and each edit applies to the current state, not to a stale
// copy (an entry deleted in another window is detected by `id`). The lock is in fileLock.ts.

import * as crypto from 'crypto';
import * as fs from 'fs';
import { withFileLock } from './fileLock';
import { writeFileAtomic } from './atomic';

export interface ManualEntry {
  id: string;
  /** Project name in the UI (architecture.md 7.2, 10.3). Compared case-insensitively. */
  project: string;
  start: string;
  /** `null`: timer running (at most one per project, D47). */
  end: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ManualData {
  version: 1;
  entries: ManualEntry[];
  /** Entries that are not understood: kept as is when rewriting. */
  unknown: unknown[];
}

/** The file exists but cannot be interpreted: it is not rewritten, so as not to lose entries. */
export class ManualFileError extends Error {
  constructor(readonly reason: 'unreadable' | 'version') {
    super(reason === 'version' ? 'manual.json has a newer version' : 'manual.json is not valid JSON');
  }
}

export const LONG_RUN_MS = 4 * 60 * 60_000;
export const LONG_ENTRY_MS = 12 * 60 * 60_000;
/** A timer stopped before this minimum is discarded (started by mistake). */
export const MIN_ENTRY_MS = 60_000;

export const emptyManual = (): ManualData => ({ version: 1, entries: [], unknown: [] });

const isIso = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));

function parseEntry(e: unknown): ManualEntry | null {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  const o = e as Record<string, unknown>;
  if (typeof o.id !== 'string' || !o.id) return null;
  if (typeof o.project !== 'string' || !o.project.trim()) return null;
  if (!isIso(o.start)) return null;
  if (o.end !== null && o.end !== undefined && !isIso(o.end)) return null;
  return {
    id: o.id,
    project: o.project,
    start: o.start,
    end: isIso(o.end) ? o.end : null,
    note: typeof o.note === 'string' && o.note ? o.note : null,
    createdAt: typeof o.createdAt === 'string' ? o.createdAt : o.start,
    updatedAt: typeof o.updatedAt === 'string' ? o.updatedAt : o.start,
  };
}

/** Throws `ManualFileError` if the JSON is invalid or from a later version (architecture.md 4.4). */
export function parseManual(text: string): ManualData {
  let raw: unknown;
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new ManualFileError('unreadable');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ManualFileError('unreadable');
  const o = raw as Record<string, unknown>;
  if (typeof o.version === 'number' && o.version > 1) throw new ManualFileError('version');
  const out = emptyManual();
  if (!Array.isArray(o.entries)) return out;
  for (const e of o.entries) {
    const entry = parseEntry(e);
    if (entry) out.entries.push(entry);
    else out.unknown.push(e);
  }
  return out;
}

export function serializeManual(m: ManualData): string {
  return JSON.stringify({ version: 1, entries: [...m.entries, ...m.unknown] }, null, 2) + '\n';
}

/** A missing file is an empty file; an unreadable one throws `ManualFileError`. */
export async function readManual(file: string): Promise<ManualData> {
  let text: string;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyManual();
    throw err;
  }
  return parseManual(text);
}

export interface UpdateResult<T> {
  data: ManualData;
  result: T;
}

/**
 * Lock → re-read → `mutate` (modifies `data` in place) → atomic write. If `mutate`
 * returns `{ write: false }`, nothing is written (nothing changed).
 */
export async function updateManual<T>(
  file: string,
  lockFile: string,
  mutate: (data: ManualData) => { result: T; write: boolean },
): Promise<UpdateResult<T>> {
  return withFileLock(lockFile, async () => {
    const data = await readManual(file);
    const { result, write } = mutate(data);
    if (write) await writeFileAtomic(file, serializeManual(data));
    return { data, result };
  });
}

// --- Queries ---------------------------------------------------------------------------

export const sameProject = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Running timers (there can be several, one per project: D47), oldest to newest. */
export function runningEntries(m: ManualData): ManualEntry[] {
  return m.entries.filter((e) => e.end === null).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

/** A project's running timer; if for some reason there is more than one, the most recent. */
export function runningFor(m: ManualData, project: string): ManualEntry | null {
  const mine = runningEntries(m).filter((e) => sameProject(e.project, project));
  return mine.length ? mine[mine.length - 1] : null;
}

/** A project's entries, most recent to oldest (by start). */
export function entriesFor(m: ManualData, project: string): ManualEntry[] {
  return m.entries
    .filter((e) => sameProject(e.project, project))
    .sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
}

/** Projects with entries, once each (case-insensitive), in alphabetical order. */
export function projectsWithEntries(m: ManualData): string[] {
  return mergeProjectNames(m.entries.map((e) => e.project)).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: 'base' }),
  );
}

/**
 * Order of the project QuickPicks: first the current window's project (highlighted),
 * then those with a running timer and the rest in their original order.
 */
export function orderProjectChoices<T>(items: readonly T[], nameOf: (x: T) => string, current: string | null, running: (name: string) => boolean): T[] {
  const rank = (x: T) => (current && sameProject(nameOf(x), current) ? 0 : running(nameOf(x)) ? 1 : 2);
  return items.map((x, i) => ({ x, i })).sort((a, b) => rank(a.x) - rank(b.x) || a.i - b.i).map((e) => e.x);
}

/** Merges name lists without repeats (case-insensitive); keeps the first one seen. */
export function mergeProjectNames(...lists: ReadonlyArray<readonly string[]>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const name of list) {
      const key = name.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(name.trim());
    }
  }
  return out;
}

// --- Changes (on freshly read data, inside the lock) ------------------------------------

const iso = (ms: number) => new Date(ms).toISOString();

/** Stops a timer; if it lasted less than `MIN_ENTRY_MS`, discards it. */
function stopInPlace(m: ManualData, e: ManualEntry, endMs: number, nowMs: number): 'stopped' | 'discarded' {
  const startMs = Date.parse(e.start);
  const end = Math.max(endMs, startMs);
  if (end - startMs < MIN_ENTRY_MS) {
    m.entries = m.entries.filter((x) => x !== e);
    return 'discarded';
  }
  e.end = iso(end);
  e.updatedAt = iso(nowMs);
  return 'stopped';
}

export interface StopResult {
  entry: ManualEntry;
  outcome: 'stopped' | 'discarded';
}

/**
 * Stops timer `id` at `endMs` (now, or the time chosen with **Stop at…**). `null`
 * if it is no longer running (another window stopped or deleted it). The others keep running.
 */
export function stopTimerEntry(m: ManualData, id: string, nowMs: number, endMs: number = nowMs): StopResult | null {
  const e = m.entries.find((x) => x.id === id && x.end === null);
  if (!e) return null;
  const outcome = stopInPlace(m, e, endMs, nowMs);
  return { entry: { ...e }, outcome };
}

/**
 * Starts a timer in `project` without touching other projects' timers (D47: several at once,
 * one per project). `null` if that project already has one running.
 */
export function startTimer(m: ManualData, project: string, nowMs: number, opts: { id?: string } = {}): ManualEntry | null {
  if (runningFor(m, project)) return null;
  const started: ManualEntry = {
    id: opts.id ?? crypto.randomUUID(),
    project: project.trim(),
    start: iso(nowMs),
    end: null,
    note: null,
    createdAt: iso(nowMs),
    updatedAt: iso(nowMs),
  };
  m.entries.push(started);
  return started;
}

export function addEntry(
  m: ManualData,
  input: { project: string; startMs: number; endMs: number; note: string | null },
  nowMs: number,
  id: string = crypto.randomUUID(),
): ManualEntry {
  const entry: ManualEntry = {
    id,
    project: input.project.trim(),
    start: iso(input.startMs),
    end: iso(input.endMs),
    note: cleanNote(input.note),
    createdAt: iso(nowMs),
    updatedAt: iso(nowMs),
  };
  m.entries.push(entry);
  return entry;
}

export type EntryPatch =
  | { kind: 'start'; ms: number }
  | { kind: 'end'; ms: number }
  | { kind: 'note'; note: string | null }
  | { kind: 'project'; project: string }
  | { kind: 'delete' };

export type EditOutcome = 'ok' | 'missing' | 'invalid';

/**
 * Applies a change to an entry by `id`. `missing` if another window deleted it; `invalid` if
 * the result fails validation against the current data (e.g. the start would end up
 * after the end another window just changed).
 */
export function editEntry(m: ManualData, id: string, patch: EntryPatch, nowMs: number): EditOutcome {
  const e = m.entries.find((x) => x.id === id);
  if (!e) return 'missing';
  switch (patch.kind) {
    case 'delete':
      m.entries = m.entries.filter((x) => x !== e);
      return 'ok';
    case 'start': {
      const endMs = e.end === null ? null : Date.parse(e.end);
      if (validateSpan(patch.ms, endMs, nowMs).error) return 'invalid';
      e.start = iso(patch.ms);
      break;
    }
    case 'end':
      if (e.end === null || validateSpan(Date.parse(e.start), patch.ms, nowMs).error) return 'invalid';
      e.end = iso(patch.ms);
      break;
    case 'note':
      e.note = cleanNote(patch.note);
      break;
    case 'project':
      if (!patch.project.trim()) return 'invalid';
      // A running timer cannot move to a project that already has one (one per project).
      if (e.end === null) {
        const other = runningFor(m, patch.project);
        if (other && other !== e) return 'invalid';
      }
      e.project = patch.project.trim();
      break;
  }
  e.updatedAt = iso(nowMs);
  return 'ok';
}

export function cleanNote(note: string | null | undefined): string | null {
  const t = (note ?? '').replace(/\s+/g, ' ').trim();
  return t ? t : null;
}

// --- Times, validation and formatting ---------------------------------------------------

const FULL = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T]+(\d{1,2}):(\d{2})$/;
const SHORT = /^(\d{1,2}):(\d{2})$/;

function localMs(y: number, mo: number, d: number, h: number, mi: number): number | null {
  if (h > 23 || mi > 59 || mo < 1 || mo > 12 || d < 1) return null;
  const date = new Date(y, mo - 1, d, h, mi, 0, 0);
  // Rejects dates that do not exist (2026-02-30 would roll over to March 2).
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  return date.getTime();
}

/**
 * Local time `YYYY-MM-DD HH:mm` or `HH:mm`. Without `ref`, `HH:mm` is today. With `ref` (the start,
 * when entering an end), `HH:mm` is on `ref`'s day and, if it is not after it, on the next day:
 * an end of `01:30` for a span that started at 23:00 crosses midnight.
 */
export function parseLocalTime(text: string, nowMs: number, ref: number | null = null): number | null {
  const s = text.trim();
  const full = FULL.exec(s);
  if (full) {
    const [, y, mo, d, h, mi] = full.map(Number);
    return localMs(y, mo, d, h, mi);
  }
  const short = SHORT.exec(s);
  if (!short) return null;
  const [, h, mi] = short.map(Number);
  const base = new Date(ref ?? nowMs);
  const ms = localMs(base.getFullYear(), base.getMonth() + 1, base.getDate(), h, mi);
  if (ms === null || ref === null || ms > ref) return ms;
  const next = new Date(ms);
  next.setDate(next.getDate() + 1);
  return next.getTime();
}

export interface SpanCheck {
  error?: 'startFuture' | 'endFuture' | 'endBeforeStart';
  warning?: 'long';
}

/** End > start, nothing in the future and a warning if it exceeds 12 h. `endMs: null` = running. */
export function validateSpan(startMs: number, endMs: number | null, nowMs: number): SpanCheck {
  if (startMs > nowMs) return { error: 'startFuture' };
  if (endMs !== null) {
    if (endMs > nowMs) return { error: 'endFuture' };
    if (endMs <= startMs) return { error: 'endBeforeStart' };
  }
  return (endMs ?? nowMs) - startMs > LONG_ENTRY_MS ? { warning: 'long' } : {};
}

const localDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};

/** Possibly forgotten timer: more than 4 h or it crossed midnight (architecture.md 10.5). */
export function needsStopConfirm(startMs: number, nowMs: number): boolean {
  return nowMs - startMs > LONG_RUN_MS || localDay(startMs) !== localDay(nowMs);
}

const pad = (n: number) => String(n).padStart(2, '0');

/** `1:23` (hours:minutes, whole minutes). */
export function formatElapsed(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  return `${Math.floor(m / 60)}:${pad(m % 60)}`;
}

/** `5h 12m`, `45m`. */
export function formatHoursMinutes(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  const h = Math.floor(m / 60);
  return h ? `${h}h ${pad(m % 60)}m` : `${m}m`;
}

export function formatLocalDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function formatLocalClock(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** `YYYY-MM-DD HH:mm`, the same format `parseLocalTime` accepts. */
export function formatLocalDateTime(ms: number): string {
  return `${formatLocalDate(ms)} ${formatLocalClock(ms)}`;
}
