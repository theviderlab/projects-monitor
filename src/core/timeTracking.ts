// Work time computation (D42): reading the logs in time\, spans per
// source, closing Claude's open spans (architecture.md 10.2), project attribution (D45),
// union and split by day in local time. No `vscode` (D26).
//
// The flow is: `loadTimeLogs` (files → raw lines) → `buildSpans` (lines → spans
// with project) → `projectDays` (one project's spans → hours per day and per source).

import * as fs from 'fs';
import * as path from 'path';
import { CatalogProject, projectForFolder, projectForWorkspaceFile } from './catalog';
import { parseOpen } from './focusClock';
import { ManualEntry, readManual, sameProject } from './manualTime';
import { readFileWithRetry } from './sessions';
import { S } from './strings';
import { SessionView } from './types';
import { WindowMapping } from './windowsMap';

export type TimeSource = 'claude' | 'focus' | 'manual';
export const TIME_SOURCES: readonly TimeSource[] = ['claude', 'focus', 'manual'];

export interface Interval {
  startMs: number;
  endMs: number;
}

/** Span already attributed. `project` is the UI name (architecture.md 10.3). */
export interface SourceSpan extends Interval {
  source: TimeSource;
  project: string;
}

// --- Log lines --------------------------------------------------------------------------

/** Line from time\claude\ (reporter, D43) or from time\derived\ (leader, D44). */
export interface HistoryLine {
  atMs: number;
  state: string;
  /** Only in the reporter's lines. */
  windowId: string | null;
  projectDir: string | null;
  derived: boolean;
}

export interface FocusLine extends Interval {
  workspaceFile: string | null;
  folders: string[];
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** JSON object of a line, or `null` if it is truncated or from a later version (architecture.md 4.4). */
function parseObject(line: string): Record<string, unknown> | null {
  const t = line.trim();
  if (!t) return null;
  let o: unknown;
  try {
    o = JSON.parse(t.charCodeAt(0) === 0xfeff ? t.slice(1) : t);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const r = o as Record<string, unknown>;
  if (typeof r.v === 'number' && r.v > 1) return null;
  return r;
}

export function parseHistoryLine(line: string): HistoryLine | null {
  const o = parseObject(line);
  if (!o) return null;
  const atMs = typeof o.at === 'string' ? Date.parse(o.at) : NaN;
  const state = str(o.state);
  if (Number.isNaN(atMs) || !state) return null;
  return { atMs, state, windowId: str(o.windowId), projectDir: str(o.projectDir), derived: o.derived === true };
}

export function parseFocusLine(line: string): FocusLine | null {
  const o = parseObject(line);
  if (!o) return null;
  const startMs = typeof o.start === 'string' ? Date.parse(o.start) : NaN;
  const endMs = typeof o.end === 'string' ? Date.parse(o.end) : NaN;
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) return null;
  return {
    startMs,
    endMs,
    workspaceFile: str(o.workspaceFile),
    folders: Array.isArray(o.folders) ? o.folders.filter((f): f is string => typeof f === 'string' && !!f) : [],
  };
}

const parseLines = <T>(text: string, parse: (l: string) => T | null): T[] =>
  text.split('\n').map(parse).filter((x): x is T => x !== null);

// --- Claude spans (architecture.md 10.2) ----------------------------------------------------

export interface ClaudeSpan extends Interval {
  /** From the `working` line that opened the span (architecture.md 10.3). */
  windowId: string | null;
  projectDir: string | null;
}

export interface OpenSpanContext {
  nowMs: number;
  staleMs: number;
  /** Current view of the session (snapshot + `liveness.json`); `null` if there is no file anymore. */
  view: SessionView | null;
}

/**
 * Merges the reporter's and the derived lines of a session in `at` order (on a tie,
 * the derived one first: it closes before another span opens) and builds the `working` spans.
 */
export function claudeSpans(lines: readonly HistoryLine[], ctx: OpenSpanContext): ClaudeSpan[] {
  const sorted = lines
    .map((l, i) => ({ l, i }))
    .sort((a, b) => a.l.atMs - b.l.atMs || Number(b.l.derived) - Number(a.l.derived) || a.i - b.i)
    .map((x) => x.l);
  const out: ClaudeSpan[] = [];
  let open: { startMs: number; windowId: string | null; projectDir: string | null } | null = null;
  for (const l of sorted) {
    if (l.state === 'working') {
      if (!open && !l.derived) open = { startMs: l.atMs, windowId: l.windowId, projectDir: l.projectDir };
    } else if (open) {
      if (l.atMs > open.startMs) out.push({ ...open, endMs: l.atMs });
      open = null;
    }
  }
  if (open) {
    const endMs = openSpanEnd(open.startMs, ctx);
    if (endMs > open.startMs) out.push({ ...open, endMs });
  }
  return out;
}

/** End of a `working` span without a closing line (architecture.md 10.2). */
export function openSpanEnd(startMs: number, ctx: OpenSpanContext): number {
  const v = ctx.view;
  const rec = v?.record;
  if (v && rec && rec.state === 'working' && v.state === 'working' && v.derived === null) return ctx.nowMs;
  if (rec && rec.state !== 'working' && rec.updatedAtMs > startMs) return Math.min(ctx.nowMs, rec.updatedAtMs);
  const base = rec && rec.state === 'working' ? Math.max(startMs, rec.updatedAtMs) : startMs;
  return Math.min(ctx.nowMs, base + ctx.staleMs);
}

// --- Attribution (D45) -------------------------------------------------------------------

export interface AttributionContext {
  /** Catalog; empty without `workspacesFolder` (everything goes to Other). */
  projects: readonly CatalogProject[];
  /** `windows` from time\windows.json. */
  windows: Readonly<Record<string, WindowMapping>>;
}

/** **Other** name for a folder: the last segment, like the reporter's `projectName`. */
export function otherName(dir: string | null): string {
  if (!dir) return S.unknownProject;
  return path.win32.basename(dir.replace(/[\\/]+$/, '')) || dir;
}

/** architecture.md 7.2 step by step: window with a catalog `.code-workspace` → `projectDir` → Other. */
export function projectForClaude(windowId: string | null, projectDir: string | null, ctx: AttributionContext): string {
  const wsFile = windowId ? ctx.windows[windowId]?.workspaceFile : null;
  const byWs = wsFile ? projectForWorkspaceFile(wsFile, ctx.projects) : null;
  if (byWs) return byWs.name;
  const byDir = projectDir ? projectForFolder(projectDir, ctx.projects) : null;
  return byDir ? byDir.name : otherName(projectDir);
}

/** Catalog `workspaceFile` → the first folder that falls in the catalog → Other by the first one; with no folders, `null`. */
export function projectForFocus(workspaceFile: string | null, folders: readonly string[], ctx: AttributionContext): string | null {
  const byWs = workspaceFile ? projectForWorkspaceFile(workspaceFile, ctx.projects) : null;
  if (byWs) return byWs.name;
  for (const f of folders) {
    const p = projectForFolder(f, ctx.projects);
    if (p) return p.name;
  }
  return folders.length ? otherName(folders[0]) : null;
}

// --- Reading ----------------------------------------------------------------------------

export interface TimeLogs {
  /** Per session: reporter and derived lines, unsorted. */
  history: Map<string, HistoryLine[]>;
  /** Closed and open spans (the latter up to their `lastActiveAt`, architecture.md 10.6). */
  focus: FocusLine[];
  manual: ManualEntry[];
  /** Files that could not be read (an unreadable manual.json included). */
  unreadable: string[];
}

export interface TimeLogPaths {
  timeClaude: string;
  timeDerived: string;
  timeFocus: string;
  timeManual: string;
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(dir);
  } catch {
    return [];
  }
}

/** Reads all of time\ (architecture.md 10.6: no index or cache). An unreadable file is skipped and reported. */
export async function loadTimeLogs(p: TimeLogPaths): Promise<TimeLogs> {
  const out: TimeLogs = { history: new Map(), focus: [], manual: [], unreadable: [] };
  const read = async (file: string): Promise<string | null> => {
    try {
      return await readFileWithRetry(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') out.unreadable.push(file);
      return null;
    }
  };
  for (const dir of [p.timeClaude, p.timeDerived]) {
    for (const name of await listDir(dir)) {
      if (!name.toLowerCase().endsWith('.jsonl')) continue;
      const text = await read(path.join(dir, name));
      if (text === null) continue;
      const sid = name.slice(0, -'.jsonl'.length);
      const lines = parseLines(text, parseHistoryLine);
      const derived = dir === p.timeDerived;
      // Only derived lines can close; they never open a span.
      for (const l of lines) l.derived = l.derived || derived;
      out.history.set(sid, [...(out.history.get(sid) ?? []), ...lines]);
    }
  }
  for (const name of await listDir(p.timeFocus)) {
    const lower = name.toLowerCase();
    const file = path.join(p.timeFocus, name);
    if (lower.endsWith('.open.json')) {
      const text = await read(file);
      const o = text === null ? null : parseOpen(text);
      if (o && o.lastActiveMs > o.startMs) {
        out.focus.push({ startMs: o.startMs, endMs: o.lastActiveMs, workspaceFile: o.workspaceFile, folders: o.folders });
      }
    } else if (lower.endsWith('.jsonl')) {
      const text = await read(file);
      if (text !== null) out.focus.push(...parseLines(text, parseFocusLine));
    }
  }
  try {
    out.manual = (await readManual(p.timeManual)).entries;
  } catch {
    out.unreadable.push(p.timeManual);
  }
  return out;
}

// --- Attributed spans -------------------------------------------------------------------

export interface BuildContext extends AttributionContext {
  nowMs: number;
  staleMs: number;
  /** Current views by `sessionId` (to close the open spans). */
  views: ReadonlyMap<string, SessionView>;
}

export function buildSpans(logs: TimeLogs, ctx: BuildContext): SourceSpan[] {
  const out: SourceSpan[] = [];
  for (const [sid, lines] of logs.history) {
    const spans = claudeSpans(lines, { nowMs: ctx.nowMs, staleMs: ctx.staleMs, view: ctx.views.get(sid) ?? null });
    for (const s of spans) {
      out.push({ source: 'claude', project: projectForClaude(s.windowId, s.projectDir, ctx), startMs: s.startMs, endMs: s.endMs });
    }
  }
  for (const f of logs.focus) {
    const project = projectForFocus(f.workspaceFile, f.folders, ctx);
    if (project) out.push({ source: 'focus', project, startMs: f.startMs, endMs: Math.min(f.endMs, ctx.nowMs) });
  }
  for (const e of logs.manual) {
    const startMs = Date.parse(e.start);
    // The running timer counts until *now*.
    const endMs = e.end === null ? ctx.nowMs : Date.parse(e.end);
    out.push({ source: 'manual', project: e.project.trim(), startMs, endMs: Math.min(endMs, ctx.nowMs) });
  }
  return out.filter((s) => Number.isFinite(s.startMs) && Number.isFinite(s.endMs) && s.endMs > s.startMs);
}

/** Names with some span, once each (case-insensitive), alphabetical. */
export function projectsWithTime(spans: readonly SourceSpan[]): string[] {
  const seen = new Map<string, string>();
  for (const s of spans) {
    const key = s.project.toLowerCase();
    if (!seen.has(key)) seen.set(key, s.project);
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

// --- Union and days ---------------------------------------------------------------------

/** Sorted union: spans that touch or overlap are merged (D42). */
export function union(intervals: readonly Interval[]): Interval[] {
  const sorted = intervals.filter((i) => i.endMs > i.startMs).sort((a, b) => a.startMs - b.startMs);
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.startMs <= last.endMs) last.endMs = Math.max(last.endMs, i.endMs);
    else out.push({ startMs: i.startMs, endMs: i.endMs });
  }
  return out;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `YYYY-MM-DD` → local midnight; `NaN` if it is not a valid date. */
export function dayStartMs(day: string): number {
  const m = DAY_RE.exec(day);
  if (!m) return NaN;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const date = new Date(y, mo, d);
  return date.getFullYear() === y && date.getMonth() === mo && date.getDate() === d ? date.getTime() : NaN;
}

/** Local day of an instant, `YYYY-MM-DD`. */
export function dayOf(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Adds `n` calendar days (respects DST changes: they are not fixed 24 h). */
export function addDays(day: string, n: number): string {
  const m = DAY_RE.exec(day);
  if (!m) return day;
  return dayOf(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n).getTime());
}

/** Days from `from` to `to`, both included; empty if `from` > `to` or either is invalid. */
export function daysBetween(from: string, to: string): string[] {
  if (Number.isNaN(dayStartMs(from)) || Number.isNaN(dayStartMs(to)) || from > to) return [];
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Milliseconds of `intervals` (already merged, no overlap) that fall on each day of `days`. */
export function splitByDay(intervals: readonly Interval[], days: readonly string[]): number[] {
  return days.map((day) => {
    const start = dayStartMs(day);
    const end = dayStartMs(addDays(day, 1));
    let ms = 0;
    for (const i of intervals) {
      const a = Math.max(i.startMs, start);
      const b = Math.min(i.endMs, end);
      if (b > a) ms += b - a;
    }
    return ms;
  });
}

export interface DayTime {
  day: string;
  /** Union of the three sources (D42). */
  totalMs: number;
  /** Each source is the union of its own spans: they can add up to more than `totalMs` (architecture.md 10.1). */
  claudeMs: number;
  focusMs: number;
  manualMs: number;
}

/** Hours per day of a project in a range, with every day (empty ones too). */
export function projectDays(spans: readonly SourceSpan[], project: string, from: string, to: string): DayTime[] {
  const days = daysBetween(from, to);
  const mine = spans.filter((s) => sameProject(s.project, project));
  const of = (src: TimeSource | null) => splitByDay(union(mine.filter((s) => src === null || s.source === src)), days);
  const total = of(null);
  const claude = of('claude');
  const focus = of('focus');
  const manual = of('manual');
  return days.map((day, i) => ({ day, totalMs: total[i], claudeMs: claude[i], focusMs: focus[i], manualMs: manual[i] }));
}
