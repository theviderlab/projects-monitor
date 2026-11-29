// time\reports.json (D48): end date of the last report of each project.
//
// `{ "version": 1, "projects": { "<project>": { "lastEnd": "2026-11-22", "reportedAt": "…" } } }`
// The key is the project name (architecture.md 10.3), looked up case-insensitively. Written
// with `reports.lock` (fileLock.ts) and tmp + rename; an unreadable file or one from a later
// version is never rewritten (architecture.md 4.4). `lastEnd` never goes back.

import * as fs from 'fs';
import { writeFileAtomic } from './atomic';
import { withFileLock } from './fileLock';
import { sameProject } from './manualTime';
import { addDays, dayStartMs } from './timeTracking';

export interface ReportMark {
  lastEnd: string;
  reportedAt: string;
}

export type ReportsMap = Record<string, ReportMark>;

export class ReportsFileError extends Error {
  constructor(readonly reason: 'unreadable' | 'version') {
    super(reason === 'version' ? 'reports.json has a newer version' : 'reports.json is not valid JSON');
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isDay = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(dayStartMs(v));

/** Tolerant reading (for the default range): invalid entries are discarded. */
export function parseReports(text: string): ReportsMap {
  const out: ReportsMap = {};
  let raw: unknown;
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return out;
  }
  if (!isObject(raw) || !isObject(raw.projects)) return out;
  for (const [name, e] of Object.entries(raw.projects)) {
    if (!isObject(e) || !isDay(e.lastEnd)) continue;
    out[name] = { lastEnd: e.lastEnd, reportedAt: typeof e.reportedAt === 'string' ? e.reportedAt : '' };
  }
  return out;
}

export async function readReports(file: string): Promise<ReportsMap> {
  try {
    return parseReports(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return {};
  }
}

export function lastEndFor(reports: ReportsMap, project: string): string | null {
  for (const [name, e] of Object.entries(reports)) if (sameProject(name, project)) return e.lastEnd;
  return null;
}

/** architecture.md 10.6: **From** = min(day after `lastEnd`, today) or the first day of the month; **To** = today. */
export function defaultRange(lastEnd: string | null, today: string): { from: string; to: string } {
  if (!lastEnd) return { from: `${today.slice(0, 8)}01`, to: today };
  const next = addDays(lastEnd, 1);
  return { from: next < today ? next : today, to: today };
}

async function readRawForWrite(file: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, projects: {} };
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new ReportsFileError('unreadable');
  }
  if (!isObject(raw)) throw new ReportsFileError('unreadable');
  if (typeof raw.version === 'number' && raw.version > 1) throw new ReportsFileError('version');
  if (raw.projects === undefined) raw.projects = {};
  if (!isObject(raw.projects)) throw new ReportsFileError('unreadable');
  return raw;
}

/**
 * Saves `lastEnd` = max(current, `to`) for the project and returns the saved value.
 * Replaces an entry with different capitalization; keeps the others and the keys it does not
 * understand. Throws `ReportsFileError` (does not write) or `FileLockBusyError`.
 */
export async function markReported(
  file: string,
  lockFile: string,
  project: string,
  to: string,
  nowIso: () => string = () => new Date().toISOString(),
): Promise<string> {
  if (!isDay(to)) throw new Error(`Invalid day: ${to}`);
  return withFileLock(lockFile, async () => {
    const raw = await readRawForWrite(file);
    const projects = raw.projects as Record<string, unknown>;
    let lastEnd = to;
    for (const name of Object.keys(projects)) {
      if (!sameProject(name, project)) continue;
      const prev = (projects[name] as { lastEnd?: unknown } | null)?.lastEnd;
      if (isDay(prev) && prev > lastEnd) lastEnd = prev;
      delete projects[name];
    }
    projects[project] = { lastEnd, reportedAt: nowIso() };
    raw.version = 1;
    await writeFileAtomic(file, JSON.stringify(raw, null, 2) + '\n');
    return lastEnd;
  });
}
