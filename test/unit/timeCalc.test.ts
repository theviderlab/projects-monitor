// Work time computation (architecture.md 10, src/core/timeTracking.ts). Fixed time zone with
// DST changes, to test the split by day and the 23 and 25 h days.
process.env.TZ = 'America/New_York';

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { makeProject } from '../../src/core/catalog';
import { monitorPaths } from '../../src/core/paths';
import {
  addDays,
  AttributionContext,
  buildSpans,
  claudeSpans,
  dayOf,
  daysBetween,
  dayStartMs,
  HistoryLine,
  loadTimeLogs,
  OpenSpanContext,
  openSpanEnd,
  parseFocusLine,
  parseHistoryLine,
  projectDays,
  projectForClaude,
  projectForFocus,
  projectsWithTime,
  SourceSpan,
  splitByDay,
  union,
} from '../../src/core/timeTracking';
import { DisplayState, ReportedState, SessionRecord, SessionView } from '../../src/core/types';

const MIN = 60_000;
const H = 60 * MIN;
/** Local time in the zone fixed above. */
const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const T0 = at(2026, 11, 26, 10);
const STALE = 60 * MIN;

const A = makeProject('C:\\ws\\Alpha.code-workspace', JSON.stringify({ folders: [{ path: 'C:\\src\\alpha' }] }));
const B = makeProject('C:\\ws\\Beta.code-workspace', JSON.stringify({ folders: [{ path: 'C:\\src\\beta' }, { path: 'C:\\src\\shared' }] }));
const CTX: AttributionContext = {
  projects: [A, B],
  windows: {
    wA: { workspaceFile: A.file, folders: ['C:\\src\\alpha'], updatedAt: '' },
    wX: { workspaceFile: 'C:\\elsewhere\\x.code-workspace', folders: ['C:\\src\\beta'], updatedAt: '' },
    wF: { workspaceFile: null, folders: ['C:\\loose\\tool'], updatedAt: '' },
  },
};

function rec(state: ReportedState, updatedAtMs: number): SessionRecord {
  return {
    version: 1, sessionId: 's1', projectDir: 'C:\\src\\alpha', projectName: 'alpha', cwd: null, sessionTitle: null,
    model: null, permissionMode: null, state, reason: null, tool: null, message: null,
    lastAssistantMessage: null, lastEvent: null, promptId: null, transcriptPath: null, createdAt: null,
    updatedAt: new Date(updatedAtMs).toISOString(), updatedAtMs, backgroundTasks: 0,
    host: { termProgram: null, windowId: 'wA', claudePid: 1, claudeStartedAt: null, parentPid: null },
  };
}

const view = (state: ReportedState, updatedAtMs: number, shown: DisplayState = state, derived: SessionView['derived'] = null): SessionView => ({
  record: rec(state, updatedAtMs),
  state: shown,
  derived,
});

const line = (atMs: number, state: string, derived = false): HistoryLine => ({
  atMs, state, derived, windowId: derived ? null : 'wA', projectDir: derived ? null : 'C:\\src\\alpha',
});

const octx = (nowMs: number, v: SessionView | null = null): OpenSpanContext => ({ nowMs, staleMs: STALE, view: v });
const iv = (startMs: number, endMs: number) => ({ startMs, endMs });

// --- Union --------------------------------------------------------------------------------

test('union: merges overlapping, adjacent and contained; discards empty; sorts', () => {
  assert.deepEqual(
    union([iv(T0 + 5 * H, T0 + 6 * H), iv(T0, T0 + H), iv(T0 + 30 * MIN, T0 + 2 * H), iv(T0 + 2 * H, T0 + 3 * H), iv(T0 + 4 * H, T0 + 4 * H)]),
    [iv(T0, T0 + 3 * H), iv(T0 + 5 * H, T0 + 6 * H)],
  );
  assert.deepEqual(union([iv(T0, T0 + 4 * H), iv(T0 + H, T0 + 2 * H)]), [iv(T0, T0 + 4 * H)]);
  assert.deepEqual(union([]), []);
});

// --- Claude spans -------------------------------------------------------------------------

test('claudeSpans: working → another state; repeated working does not reopen; idle without opening does nothing', () => {
  const spans = claudeSpans(
    [line(T0 - H, 'idle'), line(T0, 'working'), line(T0 + 10 * MIN, 'working'), line(T0 + 20 * MIN, 'needs_permission'),
      line(T0 + 25 * MIN, 'working'), line(T0 + 40 * MIN, 'idle')],
    octx(T0 + 2 * H),
  );
  assert.deepEqual(spans.map((s) => [s.startMs, s.endMs]), [[T0, T0 + 20 * MIN], [T0 + 25 * MIN, T0 + 40 * MIN]]);
  assert.equal(spans[0].windowId, 'wA');
  assert.equal(spans[0].projectDir, 'C:\\src\\alpha');
});

test('claudeSpans: lines are sorted by at and a derived closure cuts the span (criterion 6)', () => {
  const spans = claudeSpans(
    [line(T0 + H, 'working'), line(T0 + 2 * H, 'idle'), line(T0, 'working'), line(T0 + 7 * MIN, 'idle', true)],
    octx(T0 + 3 * H),
  );
  assert.deepEqual(spans.map((s) => [s.startMs, s.endMs]), [[T0, T0 + 7 * MIN], [T0 + H, T0 + 2 * H]]);
});

test('claudeSpans: on a time tie the derived closure goes first; a derived line never opens', () => {
  const spans = claudeSpans(
    [line(T0, 'working'), line(T0 + 10 * MIN, 'working'), line(T0 + 10 * MIN, 'idle', true), line(T0 + 20 * MIN, 'idle'),
      line(T0 + 30 * MIN, 'working', true), line(T0 + 40 * MIN, 'idle')],
    octx(T0 + H),
  );
  assert.deepEqual(spans.map((s) => [s.startMs, s.endMs]), [[T0, T0 + 10 * MIN], [T0 + 10 * MIN, T0 + 20 * MIN]]);
});

test('openSpanEnd: alive and working → now', () => {
  const now = T0 + 3 * H;
  assert.equal(openSpanEnd(T0, octx(now, view('working', T0 + 2 * H))), now);
});

test('openSpanEnd: stale or dead process without closure → updatedAt + staleMinutes (long turn without state changes)', () => {
  const now = T0 + 10 * H;
  assert.equal(openSpanEnd(T0, octx(now, view('working', T0 + 2 * H, 'stale', 'stale'))), T0 + 2 * H + STALE);
  assert.equal(openSpanEnd(T0, octx(now, view('working', T0 + 30 * MIN, 'ended', 'process_gone'))), T0 + 30 * MIN + STALE);
  // Without going past now.
  assert.equal(openSpanEnd(T0, octx(T0 + 2 * H + 5 * MIN, view('working', T0 + 2 * H, 'stale', 'stale'))), T0 + 2 * H + 5 * MIN);
});

test('openSpanEnd: snapshot with a later different state (lost line) → its updatedAt', () => {
  assert.equal(openSpanEnd(T0, octx(T0 + 5 * H, view('idle', T0 + 45 * MIN))), T0 + 45 * MIN);
  // A snapshot before the start is no use: last resort from the start.
  assert.equal(openSpanEnd(T0, octx(T0 + 5 * H, view('idle', T0 - MIN))), T0 + STALE);
});

test('openSpanEnd: without snapshot (purged session) → start + staleMinutes, without going past now', () => {
  assert.equal(openSpanEnd(T0, octx(T0 + 5 * H)), T0 + STALE);
  assert.equal(openSpanEnd(T0, octx(T0 + 10 * MIN)), T0 + 10 * MIN);
});

test('claudeSpans: an open span that ends at its start is not counted', () => {
  assert.deepEqual(claudeSpans([line(T0, 'working')], octx(T0)), []);
});

// --- Attribution --------------------------------------------------------------------------

test('projectForClaude: window with a catalog workspace, then projectDir, then Other', () => {
  // The window wins even if projectDir belongs to another project (architecture.md 7.2, step 1).
  assert.equal(projectForClaude('wA', 'C:\\src\\beta', CTX), 'Alpha');
  // Window with a workspace outside the catalog: projectDir (most specific folder).
  assert.equal(projectForClaude('wX', 'C:\\src\\shared\\sub', CTX), 'Beta');
  // Unknown window and folder outside the catalog: Other by the last folder segment.
  assert.equal(projectForClaude('nope', 'C:\\loose\\tool\\', CTX), 'tool');
  assert.equal(projectForClaude(null, null, CTX), 'Unknown project');
  // Without a catalog everything goes to Other.
  assert.equal(projectForClaude('wA', 'C:\\src\\alpha', { projects: [], windows: CTX.windows }), 'alpha');
});

test('projectForFocus: catalog workspace, the first folder that falls in it, Other by the first; with no folders, nothing', () => {
  assert.equal(projectForFocus(A.file.toUpperCase(), [], CTX), 'Alpha');
  assert.equal(projectForFocus('C:\\elsewhere\\x.code-workspace', ['C:\\loose', 'C:\\src\\shared'], CTX), 'Beta');
  assert.equal(projectForFocus(null, ['C:\\loose\\tool', 'C:\\other'], CTX), 'tool');
  assert.equal(projectForFocus(null, [], CTX), null);
});

// --- Days ---------------------------------------------------------------------------------

test('days: dayStartMs, dayOf, addDays and daysBetween', () => {
  assert.equal(dayStartMs('2026-11-26'), at(2026, 11, 26));
  assert.ok(Number.isNaN(dayStartMs('2026-02-30')));
  assert.ok(Number.isNaN(dayStartMs('26/11/2026')));
  assert.equal(dayOf(at(2026, 11, 26, 23, 59)), '2026-11-26');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.deepEqual(daysBetween('2026-11-29', '2026-12-02'), ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']);
  assert.deepEqual(daysBetween('2026-12-02', '2026-11-29'), []);
});

test('splitByDay: a span crossing midnight is split; what is outside the range does not count', () => {
  const spans = [iv(at(2026, 11, 25, 23), at(2026, 11, 26, 1, 30)), iv(at(2026, 11, 27, 22), at(2026, 11, 28, 2))];
  assert.deepEqual(splitByDay(spans, ['2026-11-26', '2026-11-27']), [90 * MIN, 2 * H]);
});

test('splitByDay: 23 h and 25 h days with the DST change', () => {
  assert.equal(addDays('2026-03-08', 1), '2026-03-09');
  const all = [iv(at(2026, 3, 1), at(2026, 3, 20)), iv(at(2026, 10, 25), at(2026, 11, 10))];
  assert.deepEqual(splitByDay(all, ['2026-03-07', '2026-03-08', '2026-11-01', '2026-11-02']), [24 * H, 23 * H, 25 * H, 24 * H]);
});

// --- Per project --------------------------------------------------------------------------

const sp = (source: SourceSpan['source'], project: string, startMs: number, endMs: number): SourceSpan => ({ source, project, startMs, endMs });

test('projectDays: Claude in A with focus on B adds to both; watching Claude in A does not count twice (criterion 1)', () => {
  const spans = [
    sp('claude', 'Alpha', T0, T0 + H),
    sp('focus', 'Beta', T0, T0 + H),
    sp('focus', 'alpha', T0 + 30 * MIN, T0 + 90 * MIN),
    sp('manual', 'ALPHA', T0 + 80 * MIN, T0 + 2 * H),
    sp('manual', 'Alpha', T0 + 100 * MIN, T0 + 110 * MIN),
  ];
  const [a] = projectDays(spans, 'Alpha', '2026-11-26', '2026-11-26');
  assert.deepEqual(a, { day: '2026-11-26', totalMs: 2 * H, claudeMs: H, focusMs: H, manualMs: 40 * MIN });
  const [b] = projectDays(spans, 'beta', '2026-11-26', '2026-11-26');
  assert.equal(b.totalMs, H);
  assert.equal(b.claudeMs, 0);
});

test('projectDays: every day of the range, empty ones too; two sessions at once count once', () => {
  const spans = [sp('claude', 'Alpha', T0, T0 + H), sp('claude', 'Alpha', T0 + 30 * MIN, T0 + 2 * H)];
  const days = projectDays(spans, 'Alpha', '2026-11-25', '2026-11-27');
  assert.deepEqual(days.map((d) => d.totalMs), [0, 2 * H, 0]);
});

test('projectsWithTime: once per name case-insensitively, alphabetical', () => {
  assert.deepEqual(projectsWithTime([sp('focus', 'beta', 0, 1), sp('claude', 'Alpha', 0, 1), sp('manual', 'BETA', 0, 1)]), ['Alpha', 'beta']);
});

// --- Lines and files ----------------------------------------------------------------------

test('parseHistoryLine / parseFocusLine: truncated lines, missing fields or a later version are ignored', () => {
  const ok = parseHistoryLine('{"v":1,"at":"2026-11-26T14:07:43.9812345Z","state":"working","reason":null,"event":"UserPromptSubmit","projectDir":"C:\\\\a","windowId":"w"}');
  assert.deepEqual(ok, { atMs: Date.parse('2026-11-26T14:07:43.981Z'), state: 'working', windowId: 'w', projectDir: 'C:\\a', derived: false });
  assert.equal(parseHistoryLine('{"v":1,"at":"2026-11-26T14:0'), null);
  assert.equal(parseHistoryLine('{"v":2,"at":"2026-11-26T14:07:43Z","state":"working"}'), null);
  assert.equal(parseHistoryLine('{"v":1,"state":"working"}'), null);
  assert.equal(parseHistoryLine(''), null);
  assert.equal(parseHistoryLine('{"v":1,"at":"2026-11-26T14:07:43Z","state":"idle","derived":true}')?.derived, true);
  assert.equal(parseFocusLine('{"v":1,"start":"2026-11-26T10:00:00Z","end":"2026-11-26T09:00:00Z","folders":[]}'), null);
  assert.deepEqual(parseFocusLine('{"v":1,"start":"2026-11-26T10:00:00Z","end":"2026-11-26T11:00:00Z","workspaceFile":null,"folders":["C:\\\\a",3]}'), {
    startMs: Date.parse('2026-11-26T10:00:00Z'), endMs: Date.parse('2026-11-26T11:00:00Z'), workspaceFile: null, folders: ['C:\\a'],
  });
});

test('loadTimeLogs + buildSpans: the three sources from the files, with open focus and a running timer', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-calc-'));
  const paths = monitorPaths({ PROJECTS_MONITOR_ROOT: root });
  for (const d of [paths.timeClaude, paths.timeDerived, paths.timeFocus]) fs.mkdirSync(d, { recursive: true });
  const iso = (ms: number) => new Date(ms).toISOString();
  const hist = (ms: number, state: string, windowId = 'wA', projectDir = 'C:\\src\\alpha') =>
    JSON.stringify({ v: 1, at: iso(ms), state, reason: null, event: 'x', projectDir, windowId }) + '\n';

  // s1: one turn closed by the reporter and another by a derived interruption.
  fs.writeFileSync(path.join(paths.timeClaude, 's1.jsonl'),
    hist(T0, 'working') + hist(T0 + 20 * MIN, 'idle') + hist(T0 + H, 'working') + '{"v":1,"at":"cut');
  fs.writeFileSync(path.join(paths.timeDerived, 's1.jsonl'),
    JSON.stringify({ v: 1, at: iso(T0 + 70 * MIN), state: 'idle', reason: 'interrupted', derived: true, updatedAt: iso(T0 + H) }) + '\n');
  // s2: still working in a loose folder (live view).
  fs.writeFileSync(path.join(paths.timeClaude, 's2.jsonl'), hist(T0 + 2 * H, 'working', 'zz', 'C:\\loose\\tool'));
  // Focus: a closed span in Beta, an open one in Alpha and garbage.
  fs.writeFileSync(path.join(paths.timeFocus, 'wX.jsonl'),
    JSON.stringify({ v: 1, start: iso(T0), end: iso(T0 + 15 * MIN), workspaceFile: B.file, folders: B.folders }) + '\n');
  fs.writeFileSync(path.join(paths.timeFocus, 'wA.open.json'),
    JSON.stringify({ start: iso(T0 + 3 * H), lastActiveAt: iso(T0 + 3 * H + 10 * MIN), workspaceFile: A.file, folders: A.folders }));
  fs.writeFileSync(path.join(paths.timeFocus, 'wA.jsonl.tmp'), 'garbage');
  fs.writeFileSync(paths.timeManual, JSON.stringify({ version: 1, entries: [
    { id: 'm1', project: 'Beta', start: iso(T0 - 2 * H), end: iso(T0 - H), note: null, createdAt: '', updatedAt: '' },
    { id: 'm2', project: 'Alpha', start: iso(T0 + 4 * H), end: null, note: null, createdAt: '', updatedAt: '' },
  ] }));

  const logs = await loadTimeLogs(paths);
  assert.deepEqual(logs.unreadable, []);
  const now = T0 + 5 * H;
  const s2 = view('working', T0 + 4 * H);
  s2.record.sessionId = 's2';
  const spans = buildSpans(logs, { ...CTX, nowMs: now, staleMs: STALE, views: new Map([['s2', s2]]) });
  const got = spans
    .map((s) => `${s.source}|${s.project}|${(s.startMs - T0) / MIN}|${(s.endMs - T0) / MIN}`)
    .sort();
  assert.deepEqual(got, [
    'claude|Alpha|0|20',
    'claude|Alpha|60|70',
    'claude|tool|120|300',
    'focus|Alpha|180|190',
    'focus|Beta|0|15',
    'manual|Alpha|240|300',
    'manual|Beta|-120|-60',
  ]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('loadTimeLogs: an unreadable manual.json is reported and the rest is read anyway', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-calc-'));
  const paths = monitorPaths({ PROJECTS_MONITOR_ROOT: root });
  fs.mkdirSync(paths.timeClaude, { recursive: true });
  fs.writeFileSync(paths.timeManual, '{ not json');
  fs.writeFileSync(path.join(paths.timeClaude, 's.jsonl'), JSON.stringify({ v: 1, at: new Date(T0).toISOString(), state: 'working' }) + '\n');
  const logs = await loadTimeLogs(paths);
  assert.deepEqual(logs.unreadable, [paths.timeManual]);
  assert.equal(logs.history.get('s')?.length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});
