import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import { countStates, deriveView, DeriveContext, focusedSinceMs, focusLostAtMs, IDLE_TIMEOUT_MS, mostUrgent, sortByUrgency } from '../../src/core/derive';
import { parseLiveness } from '../../src/core/liveness';
import { groupByProject, normalizePath } from '../../src/core/projects';
import { readSessionsDir } from '../../src/core/sessions';
import { LivenessSnapshot, ReportedState, SessionRecord, SessionView } from '../../src/core/types';
import { computeWindowId } from '../../src/core/window';

const FIXTURES = path.resolve(__dirname, '../../../test/fixtures/sessions');
const T0 = Date.parse('2026-11-20T14:08:00Z');

function rec(id: string, state: ReportedState, updatedAtMs: number, extra: Partial<SessionRecord> = {}): SessionRecord {
  return {
    version: 1, sessionId: id, projectDir: 'C:\\p', projectName: 'p', cwd: null, sessionTitle: null,
    model: null, permissionMode: null, state, reason: null, tool: null, message: null,
    lastAssistantMessage: null, lastEvent: null, promptId: null, transcriptPath: null, createdAt: null,
    updatedAt: new Date(updatedAtMs).toISOString(), updatedAtMs, backgroundTasks: 0,
    host: { termProgram: null, windowId: null, claudePid: 100, claudeStartedAt: null, parentPid: null },
    ...extra,
  };
}

const ctx = (over: Partial<DeriveContext> = {}): DeriveContext => ({ nowMs: T0, staleMinutes: 60, liveness: null, ...over });

function live(sessions: LivenessSnapshot['sessions']): LivenessSnapshot {
  return { checkedAt: new Date(T0).toISOString(), sessions, windows: {} };
}

test('deriveView: without process data, the reported state is kept', () => {
  for (const s of ['working', 'needs_permission', 'needs_answer', 'idle', 'error', 'ended'] as const) {
    assert.deepEqual(deriveView(rec('a', s, T0 - 1000), ctx()).state, s);
  }
});

test('deriveView: stale only for working/needs_* past the threshold', () => {
  const old = T0 - 61 * 60_000;
  assert.equal(deriveView(rec('a', 'working', old), ctx()).state, 'stale');
  assert.equal(deriveView(rec('a', 'needs_answer', old), ctx()).derived, 'stale');
  assert.equal(deriveView(rec('a', 'needs_permission', T0 - 59 * 60_000), ctx()).state, 'needs_permission');
  assert.equal(deriveView(rec('a', 'idle', old), ctx()).state, 'idle');
  assert.equal(deriveView(rec('a', 'error', old), ctx()).state, 'error');
  assert.equal(deriveView(rec('a', 'working', T0 - 11 * 60_000), ctx({ staleMinutes: 10 })).state, 'stale');
});

test('deriveView: dead process → derived ended, in any state', () => {
  const l = live({ a: { claudePid: 100, alive: false } });
  for (const s of ['working', 'needs_permission', 'idle', 'error'] as const) {
    const v = deriveView(rec('a', s, T0), ctx({ liveness: l }));
    assert.equal(v.state, 'ended');
    assert.equal(v.derived, 'process_gone');
  }
  // Live process: no changes.
  assert.equal(deriveView(rec('a', 'idle', T0), ctx({ liveness: live({ a: { claudePid: 100, alive: true } }) })).state, 'idle');
});

test('deriveView: liveness for another PID (resume) does not count', () => {
  const l = live({ a: { claudePid: 99, alive: false } });
  assert.equal(deriveView(rec('a', 'idle', T0), ctx({ liveness: l })).state, 'idle');
});

test('deriveView: without claudePid, idle > 24 h → ended', () => {
  const noPid = { host: { termProgram: null, windowId: null, claudePid: null, claudeStartedAt: null, parentPid: null } };
  assert.equal(deriveView(rec('a', 'idle', T0 - IDLE_TIMEOUT_MS - 1, noPid), ctx()).derived, 'idle_timeout');
  assert.equal(deriveView(rec('a', 'idle', T0 - IDLE_TIMEOUT_MS + 60_000, noPid), ctx()).state, 'idle');
  // With a PID, the 24 h threshold does not apply.
  assert.equal(deriveView(rec('a', 'idle', T0 - IDLE_TIMEOUT_MS - 1), ctx()).state, 'idle');
});

test('sortByUrgency: urgency and then updatedAt descending', () => {
  const views: SessionView[] = [
    rec('idle', 'idle', T0),
    rec('work', 'working', T0),
    rec('err', 'error', T0 - 5000),
    rec('perm-old', 'needs_permission', T0 - 9000),
    rec('ans', 'needs_answer', T0),
    rec('end', 'ended', T0),
    rec('perm-new', 'needs_permission', T0 - 1000),
    rec('stale', 'working', T0 - 2 * 3600_000),
  ].map((r) => deriveView(r, ctx()));
  assert.deepEqual(
    sortByUrgency(views).map((v) => v.record.sessionId),
    ['perm-new', 'perm-old', 'ans', 'err', 'stale', 'work', 'idle', 'end'],
  );
  assert.equal(mostUrgent(views)?.record.sessionId, 'perm-new');
  assert.equal(mostUrgent([deriveView(rec('e', 'ended', T0), ctx())]), null);
  assert.deepEqual(countStates(views), { needsYou: 3, problem: 2, working: 1, idle: 1, ended: 1 });
});

test('groupByProject with fixtures: groups by normalized projectDir and hides ended-only projects', async () => {
  const { sessions } = await readSessionsDir(FIXTURES);
  const groups = groupByProject(sessions.map((s) => deriveView(s, ctx())));
  assert.deepEqual(groups.map((g) => g.name), ['alpha', 'demo ñ']);
  const demo = groups[1];
  // `...demo ñ\` and `...demo ñ` are the same project.
  assert.deepEqual(demo.sessions.map((s) => s.record.sessionId), ['s-perm', 's-idle']);
  assert.equal(demo.top?.state, 'needs_permission');
});

test('groupByProject: without projectDir goes last', () => {
  const views = [
    rec('x', 'idle', T0, { projectDir: null, projectName: null }),
    rec('y', 'idle', T0, { projectDir: 'C:\\b', projectName: 'b' }),
  ].map((r) => deriveView(r, ctx()));
  assert.deepEqual(groupByProject(views).map((g) => g.name), ['b', 'Unknown project']);
});

test('normalizePath', () => {
  assert.equal(normalizePath('C:\\Users\\X\\Proj\\'), 'c:\\users\\x\\proj');
  assert.equal(normalizePath('c:/users/x/proj'), 'c:\\users\\x\\proj');
  assert.equal(normalizePath('C:\\'), 'c:\\');
});

test('parseLiveness: tolerates invalid entries', () => {
  const l = parseLiveness(JSON.stringify({
    checkedAt: '2026-11-23T10:00:00Z',
    sessions: { a: { claudePid: 1, alive: false }, b: { alive: 'yes' }, c: null },
    windows: { w: { pid: 2, alive: true } },
  }));
  assert.deepEqual(l, {
    checkedAt: '2026-11-23T10:00:00Z',
    sessions: { a: { claudePid: 1, alive: false } },
    windows: { w: { pid: 2, alive: true } },
  });
  assert.equal(parseLiveness('{}'), null);
  assert.equal(parseLiveness('nope'), null);
});

test('computeWindowId: stable per workspace, case-insensitive', () => {
  const a = computeWindowId('file:///c%3A/Users/X/proj.code-workspace');
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.equal(a, computeWindowId('file:///C%3A/Users/X/Proj.code-workspace'));
  assert.notEqual(a, computeWindowId('file:///c%3A/Users/X/other'));
  assert.match(computeWindowId(null), /^[0-9a-f]{32}$/);
  assert.notEqual(computeWindowId(null), computeWindowId(null));
});

test('deriveView: needs_* with the window that lost focus afterwards → working "answered" (D52)', () => {
  const host = { termProgram: null, windowId: 'w1', claudePid: 100, claudeStartedAt: null, parentPid: null };
  const lost = new Map([['w1', T0 - 1000]]);
  for (const s of ['needs_permission', 'needs_answer'] as const) {
    const v = deriveView(rec('a', s, T0 - 5000, { host }), ctx({ focusLostAtMs: lost }));
    assert.equal(v.state, 'working');
    assert.equal(v.derived, 'answered');
  }
  // Lost focus before the request: stays in needs_*.
  assert.equal(deriveView(rec('a', 'needs_permission', T0 - 500, { host }), ctx({ focusLostAtMs: lost })).state, 'needs_permission');
  // Another window, without windowId or without registry: no changes.
  const other = { ...host, windowId: 'w2' };
  assert.equal(deriveView(rec('a', 'needs_permission', T0 - 5000, { host: other }), ctx({ focusLostAtMs: lost })).state, 'needs_permission');
  assert.equal(deriveView(rec('a', 'needs_permission', T0 - 5000), ctx({ focusLostAtMs: lost })).state, 'needs_permission');
  assert.equal(deriveView(rec('a', 'needs_permission', T0 - 5000, { host }), ctx()).state, 'needs_permission');
  // Only needs_*: reported error and working do not change.
  assert.equal(deriveView(rec('a', 'error', T0 - 5000, { host }), ctx({ focusLostAtMs: lost })).derived, null);
  assert.equal(deriveView(rec('a', 'working', T0 - 5000, { host }), ctx({ focusLostAtMs: lost })).derived, null);
  // stale wins past the threshold.
  const old = T0 - 61 * 60_000;
  assert.equal(deriveView(rec('a', 'needs_permission', old, { host }), ctx({ focusLostAtMs: lost })).state, 'stale');
});

test('deriveView: needs_* in a window that already had focus is born "answered" (D52)', () => {
  const host = { termProgram: null, windowId: 'w1', claudePid: 100, claudeStartedAt: null, parentPid: null };
  const since = new Map([['w1', T0 - 5000]]);
  for (const s of ['needs_permission', 'needs_answer'] as const) {
    const v = deriveView(rec('a', s, T0 - 1000, { host }), ctx({ focusedSinceMs: since }));
    assert.equal(v.state, 'working');
    assert.equal(v.derived, 'answered');
  }
  // Same instant: counts as focused.
  assert.equal(deriveView(rec('a', 'needs_permission', T0 - 5000, { host }), ctx({ focusedSinceMs: since })).derived, 'answered');
  // Gained focus after the request: stays red.
  assert.equal(deriveView(rec('a', 'needs_permission', T0 - 6000, { host }), ctx({ focusedSinceMs: since })).state, 'needs_permission');
  // Another focused window or without windowId: no changes.
  const other = { ...host, windowId: 'w2' };
  assert.equal(deriveView(rec('a', 'needs_permission', T0 - 1000, { host: other }), ctx({ focusedSinceMs: since })).state, 'needs_permission');
  assert.equal(deriveView(rec('a', 'needs_permission', T0 - 1000), ctx({ focusedSinceMs: since })).state, 'needs_permission');
  // Only needs_*.
  assert.equal(deriveView(rec('a', 'error', T0 - 1000, { host }), ctx({ focusedSinceMs: since })).derived, null);
});

test('focusedSinceMs: only focused windows with focusChangedAt (D52)', () => {
  const m = focusedSinceMs([
    { windowId: 'a', pid: 1, workspaceFile: null, folders: [], focused: true, focusChangedAtMs: 5 },
    { windowId: 'b', pid: 2, workspaceFile: null, folders: [], focused: false, focusChangedAtMs: 6 },
    { windowId: 'c', pid: 3, workspaceFile: null, folders: [], focused: true },
    { windowId: 'd', pid: 4, workspaceFile: null, folders: [] },
  ]);
  assert.deepEqual([...m], [['a', 5]]);
});

test('focusLostAtMs: only the registry entries that publish it (D52)', () => {
  const m = focusLostAtMs([
    { windowId: 'a', pid: 1, workspaceFile: null, folders: [], focusLostAtMs: 5 },
    { windowId: 'b', pid: 2, workspaceFile: null, folders: [] },
  ]);
  assert.deepEqual([...m], [['a', 5]]);
});

test('"answered" counts as working: does not add to needs you or lead by urgency (D52)', () => {
  const host = { termProgram: null, windowId: 'w1', claudePid: 100, claudeStartedAt: null, parentPid: null };
  const c = ctx({ focusLostAtMs: new Map([['w1', T0]]) });
  const views = [deriveView(rec('a', 'needs_permission', T0 - 5000, { host }), c), deriveView(rec('b', 'idle', T0), c)];
  const counts = countStates(views);
  assert.equal(counts.needsYou, 0);
  assert.equal(counts.working, 1);
  assert.equal(mostUrgent(views)?.record.sessionId, 'a'); // working (4) before idle (5)
});

test('"answered" leads the pure working ones, even if older (D54)', () => {
  const host = { termProgram: null, windowId: 'w1', claudePid: 100, claudeStartedAt: null, parentPid: null };
  const c = ctx({ focusLostAtMs: new Map([['w1', T0]]) });
  const views = [
    deriveView(rec('work', 'working', T0), c),
    deriveView(rec('ans', 'needs_permission', T0 - 5000, { host }), c),
    deriveView(rec('perm', 'needs_permission', T0 - 9000), c),
  ];
  assert.deepEqual(sortByUrgency(views).map((v) => v.record.sessionId), ['perm', 'ans', 'work']);
  assert.equal(mostUrgent(views.filter((v) => v.record.sessionId !== 'perm'))?.record.sessionId, 'ans');
});

test('deriveView: the state\answered\ mark keeps "answered" without focusLostAt, only for that updatedAt (D52)', () => {
  const r = rec('a', 'needs_permission', T0 - 5000);
  assert.equal(deriveView(r, ctx({ answered: new Map([['a', r.updatedAt]]) })).derived, 'answered');
  assert.equal(deriveView(r, ctx({ answered: new Map([['a', 'other']]) })).state, 'needs_permission');
  // A later working or idle is not affected by an old mark.
  const w = rec('a', 'idle', T0 - 5000);
  assert.equal(deriveView(w, ctx({ answered: new Map([['a', w.updatedAt]]) })).derived, null);
});
