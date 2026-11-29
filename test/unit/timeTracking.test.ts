import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ACTIVE_LAG_MS,
  ClosedSpan,
  FocusClock,
  OPEN_STALE_MS,
  openPath,
  closedPath,
  parseOpen,
  recoverAbandoned,
  recoverOpen,
  writeOpen,
} from '../../src/core/focusClock';
import { HookActivity } from '../../src/core/hookActivity';
import { LeaderLock } from '../../src/core/leader';
import { LivenessMonitor } from '../../src/core/livenessMonitor';
import { monitorPaths } from '../../src/core/paths';
import { ClosureWriter, deadClosureMs, pendingClosures } from '../../src/core/timeClosures';
import { DAY_MS, purgeTimeLogs } from '../../src/core/timeRetention';
import { InterruptDetector } from '../../src/core/transcript';
import { LivenessSnapshot, ReportedState, SessionRecord } from '../../src/core/types';
import { parseWindowsMap, readWindowsMap, recordWindow, WindowsMapFileError } from '../../src/core/windowsMap';

const T0 = Date.parse('2026-11-26T10:00:00Z');
const S = 1000;
const MIN = 60 * S;
const WS = { workspaceFile: 'C:\\ws\\a.code-workspace', folders: ['C:\\a'] };

function rec(id: string, state: ReportedState, updatedAtMs: number, extra: Partial<SessionRecord> = {}): SessionRecord {
  return {
    version: 1, sessionId: id, projectDir: 'C:\\a', projectName: 'a', cwd: null, sessionTitle: null,
    model: null, permissionMode: null, state, reason: null, tool: null, message: null,
    lastAssistantMessage: null, lastEvent: null, promptId: null, transcriptPath: null, createdAt: null,
    updatedAt: new Date(updatedAtMs).toISOString(), updatedAtMs, backgroundTasks: 0,
    host: { termProgram: null, windowId: 'w1', claudePid: 1, claudeStartedAt: null, parentPid: null },
    ...extra,
  };
}

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-time-'));
  return { root, paths: monitorPaths({ PROJECTS_MONITOR_ROOT: root }) };
}

const clock = (idleMin = 10) => new FocusClock(idleMin * MIN, () => WS);
const startOf = (c: FocusClock): number | null => c.open?.startMs ?? null;
const span = (startMs: number, endMs: number): ClosedSpan => ({ startMs, endMs, ...WS });

// --- FocusClock --------------------------------------------------------------------------

test('FocusClock: opens with focus and activity, closes on focus loss at that moment', () => {
  const c = clock();
  assert.equal(c.windowState(true, true, T0), null);
  assert.equal(startOf(c), T0);
  assert.deepEqual(c.windowState(false, true, T0 + 5 * MIN), span(T0, T0 + 5 * MIN));
  assert.equal(c.open, null);
});

test('FocusClock: regaining focus does not open until the first input (active)', () => {
  const c = clock();
  c.windowState(true, false, T0);
  assert.equal(c.open, null, 'focus without activity');
  c.windowState(true, true, T0 + 5 * S);
  assert.equal(startOf(c), T0 + 5 * S);
});

test('FocusClock: inactivity cuts at the last activity (active drops 45 s later)', () => {
  const c = clock(10);
  c.windowState(true, true, T0);
  c.tick(T0 + MIN); // active: lastActive = T0 + 1 min
  c.windowState(true, false, T0 + 2 * MIN); // last input ≈ T0 + 2 min − 45 s
  const last = T0 + 2 * MIN - ACTIVE_LAG_MS;
  assert.equal(c.tick(last + 9 * MIN), null, '10 min have not elapsed yet');
  assert.deepEqual(c.tick(last + 10 * MIN), span(T0, last));
  assert.equal(c.open, null);
});

test('FocusClock: with active true there is no inactivity cutoff', () => {
  const c = clock(10);
  c.windowState(true, true, T0);
  for (let m = 1; m <= 30; m++) assert.equal(c.tick(T0 + m * MIN), null);
  assert.equal(c.open?.lastActiveMs, T0 + 30 * MIN);
});

test('FocusClock: losing focus after the inactivity ends at the last activity', () => {
  const c = clock(10);
  c.windowState(true, true, T0);
  c.windowState(true, false, T0 + MIN);
  assert.deepEqual(c.windowState(false, false, T0 + 30 * MIN), span(T0, T0 + MIN - ACTIVE_LAG_MS));
});

test('FocusClock: hooks count as activity and open with focus', () => {
  const c = clock(10);
  c.windowState(true, false, T0);
  assert.equal(c.open, null);
  c.activity(T0 + MIN); // UserPromptSubmit from the Claude panel
  assert.equal(startOf(c), T0 + MIN);
  c.activity(T0 + 8 * MIN);
  assert.equal(c.tick(T0 + 17 * MIN), null, '9 min since the last hook');
  assert.deepEqual(c.tick(T0 + 18 * MIN), span(T0 + MIN, T0 + 8 * MIN));
});

test('FocusClock: a hook without focus does not open; a late one after the inactivity opens another span', () => {
  const c = clock(10);
  c.activity(T0);
  assert.equal(c.open, null, 'no focus');
  c.windowState(true, false, T0);
  c.activity(T0 + MIN);
  c.activity(T0 + 3 * MIN);
  assert.deepEqual(c.activity(T0 + 20 * MIN), span(T0 + MIN, T0 + 3 * MIN), 'closes at the last activity');
  assert.equal(startOf(c), T0 + 20 * MIN, 'and opens a new one');
  c.activity(T0 + 40 * MIN);
  assert.equal(startOf(c), T0 + 40 * MIN, 'a zero-length span is discarded');
});

test('FocusClock: workspace change closes and reopens; stop closes', () => {
  let ws = WS;
  const c = new FocusClock(10 * MIN, () => ws);
  c.windowState(true, true, T0);
  ws = { workspaceFile: 'C:\\ws\\b.code-workspace', folders: ['C:\\b'] };
  assert.deepEqual(c.workspaceChanged(T0 + MIN), span(T0, T0 + MIN));
  assert.equal(c.open?.workspaceFile, 'C:\\ws\\b.code-workspace');
  assert.deepEqual(c.stop(T0 + 2 * MIN), { startMs: T0 + MIN, endMs: T0 + 2 * MIN, ...ws });
  assert.equal(c.stop(T0 + 3 * MIN), null);
});

// --- Focus files -------------------------------------------------------------------------

test('recoverOpen closes the .open.json at its lastActiveAt and deletes it', async () => {
  const { paths } = sandbox();
  const dir = paths.timeFocus;
  await writeOpen(dir, 'w1', { startMs: T0, lastActiveMs: T0 + 7 * MIN, ...WS });
  assert.deepEqual(parseOpen(fs.readFileSync(openPath(dir, 'w1'), 'utf8')), { startMs: T0, lastActiveMs: T0 + 7 * MIN, ...WS });
  assert.deepEqual(await recoverOpen(dir, 'w1'), span(T0, T0 + 7 * MIN));
  assert.equal(fs.existsSync(openPath(dir, 'w1')), false);
  const lines = fs.readFileSync(closedPath(dir, 'w1'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), {
    v: 1, start: new Date(T0).toISOString(), end: new Date(T0 + 7 * MIN).toISOString(), ...WS,
  });
  assert.equal(await recoverOpen(dir, 'w1'), null, 'no file');
});

test('recoverAbandoned: only dead windows, not our own, and with the file not renewed', async () => {
  const { paths } = sandbox();
  const dir = paths.timeFocus;
  const now = Date.now();
  for (const id of ['dead', 'alive', 'own', 'fresh']) await writeOpen(dir, id, { startMs: T0, lastActiveMs: T0 + MIN, ...WS });
  const old = new Date(now - OPEN_STALE_MS - MIN);
  for (const id of ['dead', 'alive', 'own']) fs.utimesSync(openPath(dir, id), old, old);
  const n = await recoverAbandoned(dir, (id) => id === 'alive', 'own', now);
  assert.equal(n, 1);
  assert.equal(fs.existsSync(openPath(dir, 'dead')), false);
  for (const id of ['alive', 'own', 'fresh']) assert.equal(fs.existsSync(openPath(dir, id)), true, id);
});

// --- HookActivity ------------------------------------------------------------------------

test('HookActivity: new prompt or leaving needs_* in this window; the first snapshot does not count', () => {
  const h = new HookActivity();
  const mine = (r: SessionRecord) => r.host.windowId === 'w1';
  assert.equal(h.update([rec('a', 'working', T0, { lastEvent: 'UserPromptSubmit' })], mine), null, 'initialization');
  assert.equal(h.update([rec('a', 'working', T0, { lastEvent: 'UserPromptSubmit' })], mine), null, 'no changes');
  assert.equal(h.update([rec('a', 'needs_permission', T0 + S, { lastEvent: 'PermissionRequest' })], mine), null);
  assert.equal(h.update([rec('a', 'working', T0 + 2 * S, { lastEvent: 'PostToolBatch' })], mine), T0 + 2 * S, 'permission answered');
  assert.equal(h.update([rec('a', 'idle', T0 + 3 * S, { lastEvent: 'Stop' })], mine), null, 'Stop no es actividad');
  const other = { ...rec('b', 'working', T0 + 4 * S, { lastEvent: 'UserPromptSubmit' }) };
  other.host = { ...other.host, windowId: 'w2' };
  assert.equal(h.update([rec('a', 'idle', T0 + 3 * S, { lastEvent: 'Stop' }), other], mine), null, 'another window');
  assert.equal(
    h.update([rec('a', 'working', T0 + 5 * S, { lastEvent: 'UserPromptSubmit' }), other], mine),
    T0 + 5 * S,
    'new prompt',
  );
});

// --- windows.json ------------------------------------------------------------------------

test('windows.json: adds, updates, keeps the other windows and does not rewrite if unchanged', async () => {
  const { paths } = sandbox();
  const file = paths.timeWindows;
  const lock = paths.timeWindowsLock;
  await recordWindow(file, lock, 'w1', WS, () => 't1');
  await recordWindow(file, lock, 'w2', { workspaceFile: null, folders: ['C:\loose'] }, () => 't2');
  const mtime = fs.statSync(file).mtimeMs;
  await recordWindow(file, lock, 'w1', WS, () => 't3');
  assert.equal(fs.statSync(file).mtimeMs, mtime, 'no changes, no write');
  await recordWindow(file, lock, 'w1', { workspaceFile: 'C:\ws\c.code-workspace', folders: [] }, () => 't4');
  const map = await readWindowsMap(file);
  assert.deepEqual(map.windows.w1, { workspaceFile: 'C:\ws\c.code-workspace', folders: [], updatedAt: 't4' });
  assert.deepEqual(map.windows.w2, { workspaceFile: null, folders: ['C:\loose'], updatedAt: 't2' });
  assert.ok(!fs.existsSync(lock), 'releases the lock');
});

test('windows.json: concurrent writes from several windows do not lose entries', async () => {
  const { paths } = sandbox();
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
  await Promise.all(
    ids.map((id) => recordWindow(paths.timeWindows, paths.timeWindowsLock, id, { workspaceFile: null, folders: [`C:\${id}`] })),
  );
  assert.deepEqual(Object.keys((await readWindowsMap(paths.timeWindows)).windows).sort(), ids);
});

test('windows.json: an unreadable file or one from a later version is not rewritten', async () => {
  const { paths } = sandbox();
  fs.mkdirSync(path.dirname(paths.timeWindows), { recursive: true });
  for (const [text, reason] of [
    ['{ broken', 'unreadable'],
    ['[1, 2]', 'unreadable'],
    ['{"version":1,"windows":[]}', 'unreadable'],
    ['{"version":2,"windows":{}}', 'version'],
  ] as const) {
    fs.writeFileSync(paths.timeWindows, text);
    await assert.rejects(
      recordWindow(paths.timeWindows, paths.timeWindowsLock, 'w1', WS),
      (e: unknown) => e instanceof WindowsMapFileError && e.reason === reason,
      text,
    );
    assert.equal(fs.readFileSync(paths.timeWindows, 'utf8'), text, 'left untouched');
    assert.ok(!fs.existsSync(paths.timeWindowsLock), 'releases the lock');
  }
});

test('windows.json: when rewriting keeps entries and keys it does not understand', async () => {
  const { paths } = sandbox();
  fs.mkdirSync(path.dirname(paths.timeWindows), { recursive: true });
  fs.writeFileSync(paths.timeWindows, JSON.stringify({ version: 1, extra: 'x', windows: { odd: 5, w2: { workspaceFile: null, folders: ['C:\\b'], updatedAt: 't' } } }));
  await recordWindow(paths.timeWindows, paths.timeWindowsLock, 'w1', WS, () => 't1');
  const raw = JSON.parse(fs.readFileSync(paths.timeWindows, 'utf8'));
  assert.equal(raw.extra, 'x');
  assert.equal(raw.windows.odd, 5);
  assert.deepEqual(raw.windows.w1, { ...WS, updatedAt: 't1' });
  assert.equal(raw.windows.w2.updatedAt, 't');
});

test('parseWindowsMap tolerates garbage', () => {
  assert.deepEqual(parseWindowsMap('no json'), { version: 1, windows: {} });
  assert.deepEqual(parseWindowsMap('{"windows":{"x":5,"y":{"folders":[1,"C:\\\\a"]}}}').windows, {
    y: { workspaceFile: null, folders: ['C:\\a'], updatedAt: '' },
  });
});

// --- Derived closures --------------------------------------------------------------------

test('deadClosureMs: transcript mtime clamped between updatedAt and deadSince', () => {
  assert.equal(deadClosureMs(T0, T0 + 10 * MIN, T0 + 3 * MIN), T0 + 3 * MIN);
  assert.equal(deadClosureMs(T0, T0 + 10 * MIN, T0 - MIN), T0, 'before the last event');
  assert.equal(deadClosureMs(T0, T0 + 10 * MIN, T0 + 60 * MIN), T0 + 10 * MIN, 'after it was seen dead');
  assert.equal(deadClosureMs(T0, T0 + 10 * MIN, null), T0 + 10 * MIN, 'no transcript');
});

const deadSnap = (sid: string, deadSince: number): LivenessSnapshot => ({
  checkedAt: new Date(deadSince + 5 * MIN).toISOString(),
  sessions: { [sid]: { claudePid: 1, alive: false, deadSince: new Date(deadSince).toISOString() } },
  windows: {},
});

test('pendingClosures: interruption at the mark and dead process; nothing for ended or alive', async () => {
  const records = [
    rec('int', 'working', T0),
    rec('dead', 'working', T0, { transcriptPath: 'C:\\t\\dead.jsonl' }),
    rec('ended', 'ended', T0),
    rec('idleInt', 'idle', T0),
  ];
  const live: LivenessSnapshot = {
    checkedAt: new Date(T0 + 20 * MIN).toISOString(),
    sessions: {
      int: { claudePid: 1, alive: true },
      dead: { claudePid: 1, alive: false, deadSince: new Date(T0 + 10 * MIN).toISOString() },
    },
    windows: {},
  };
  const out = await pendingClosures({
    records,
    liveness: live,
    marks: new Map([['int', T0 + 2 * MIN], ['idleInt', T0 + MIN]]),
    transcriptMtime: async () => T0 + 4 * MIN,
  });
  assert.deepEqual([...out.keys()].sort(), ['dead', 'int']);
  assert.deepEqual(out.get('int'), [{
    v: 1, at: new Date(T0 + 2 * MIN).toISOString(), state: 'idle', reason: 'interrupted', derived: true, updatedAt: records[0].updatedAt,
  }]);
  assert.deepEqual(out.get('dead'), [{
    v: 1, at: new Date(T0 + 4 * MIN).toISOString(), state: 'ended', reason: 'dead', derived: true, updatedAt: records[1].updatedAt,
  }]);
});

test('ClosureWriter: only once per updatedAt, also across instances (reads the file)', async () => {
  const { paths } = sandbox();
  const r = rec('s1', 'working', T0);
  const marks = new Map([['s1', T0 + MIN]]);
  const w = new ClosureWriter(paths.timeDerived, async () => null);
  assert.equal(await w.run([r], null, marks), 1);
  assert.equal(await w.run([r], null, marks), 0, 'same instance');
  assert.equal(await new ClosureWriter(paths.timeDerived, async () => null).run([r], null, marks), 0, 'another leader window');
  const r2 = rec('s1', 'working', T0 + 5 * MIN);
  assert.equal(await w.run([r2], deadSnap('s1', T0 + 9 * MIN), new Map([['s1', T0 + 6 * MIN]])), 2, 'new updatedAt: interruption and death');
  const lines = fs.readFileSync(path.join(paths.timeDerived, 's1.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => `${l.reason}@${l.at}`), [
    `interrupted@${new Date(T0 + MIN).toISOString()}`,
    `interrupted@${new Date(T0 + 6 * MIN).toISOString()}`,
    `dead@${new Date(T0 + 9 * MIN).toISOString()}`,
  ]);
});

test('InterruptDetector.markTime returns the time of the mark', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-mark-'));
  const file = path.join(dir, 't.jsonl');
  const mark = '2026-11-26T10:05:00.000Z';
  fs.writeFileSync(file, JSON.stringify({ type: 'user', message: { content: '[Request interrupted by user]' }, timestamp: mark }) + '\n');
  const d = new InterruptDetector();
  assert.equal(await d.markTime('s', file, T0), Date.parse(mark));
  assert.equal(await d.markTime('s', file, Date.parse(mark) + 1), null);
});

// --- Retention ---------------------------------------------------------------------------

test('purgeTimeLogs: expired logs, .open.json older than a day and .tmp; never windows/manual/reports', async () => {
  const { paths } = sandbox();
  const now = Date.now();
  const files = {
    oldClaude: path.join(paths.timeClaude, 'a.jsonl'),
    newClaude: path.join(paths.timeClaude, 'b.jsonl'),
    oldDerived: path.join(paths.timeDerived, 'a.jsonl'),
    oldFocus: path.join(paths.timeFocus, 'w.jsonl'),
    oldOpen: path.join(paths.timeFocus, 'x.open.json'),
    newOpen: path.join(paths.timeFocus, 'y.open.json'),
    oldTmp: path.join(paths.timeFocus, 'x.open.json.123.tmp'),
    windows: paths.timeWindows,
    manual: path.join(paths.time, 'manual.json'),
  };
  for (const f of Object.values(files)) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '{}');
  }
  const age = (f: string, ms: number) => fs.utimesSync(f, new Date(now - ms), new Date(now - ms));
  for (const f of [files.oldClaude, files.oldDerived, files.oldFocus, files.windows, files.manual]) age(f, 401 * DAY_MS);
  age(files.newClaude, 399 * DAY_MS);
  age(files.oldOpen, 2 * DAY_MS);
  age(files.newOpen, 2 * 60 * MIN);
  age(files.oldTmp, 20 * MIN);

  assert.equal(await purgeTimeLogs(paths, now, 0), 2, 'with 0 only old .open.json and .tmp');
  assert.equal(await purgeTimeLogs(paths, now, 400), 3);
  const left = Object.entries(files).filter(([, f]) => fs.existsSync(f)).map(([k]) => k).sort();
  assert.deepEqual(left, ['manual', 'newClaude', 'newOpen', 'windows']);
});

test('LivenessMonitor (leader) writes closures, recovers abandoned focus spans and purges logs', async () => {
  const { root, paths } = sandbox();
  fs.mkdirSync(paths.sessions, { recursive: true });
  const r = rec('s1', 'working', T0);
  fs.writeFileSync(path.join(paths.sessions, 's1.json'), JSON.stringify(r));
  await writeOpen(paths.timeFocus, 'gone', { startMs: T0, lastActiveMs: T0 + MIN, ...WS });
  const old = new Date(Date.now() - OPEN_STALE_MS - MIN);
  fs.utimesSync(openPath(paths.timeFocus, 'gone'), old, old);
  const m = new LivenessMonitor({
    paths,
    records: () => [r],
    ownWindowId: 'me',
    retentionMinutes: () => 60,
    leader: new LeaderLock({ file: path.join(root, 'state', 'liveness.lock') }),
    exists: () => true,
    startTimes: async () => null,
    time: { marks: () => new Map([['s1', T0 + MIN]]), retentionDays: () => 400 },
  });
  try {
    await m.runCycle();
    const derived = fs.readFileSync(path.join(paths.timeDerived, 's1.jsonl'), 'utf8').trim().split('\n');
    assert.equal(derived.length, 1);
    assert.equal(JSON.parse(derived[0]).reason, 'interrupted');
    assert.equal(fs.existsSync(openPath(paths.timeFocus, 'gone')), false);
    assert.equal(fs.readFileSync(closedPath(paths.timeFocus, 'gone'), 'utf8').trim().split('\n').length, 1);
  } finally {
    m.dispose();
  }
});
