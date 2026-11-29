import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LeaderLock } from '../../src/core/leader';
import { buildSnapshot } from '../../src/core/liveness';
import { LivenessMonitor, readWindowEntries } from '../../src/core/livenessMonitor';
import { monitorPaths } from '../../src/core/paths';
import { parseStartTimes, processExists, processStartTimes } from '../../src/core/processes';
import { ReportedState, SessionRecord } from '../../src/core/types';

function rec(id: string, state: ReportedState, pid: number | null, startedAt: string | null = null): SessionRecord {
  return {
    version: 1, sessionId: id, projectDir: 'C:\\p', projectName: 'p', cwd: null, sessionTitle: null,
    model: null, permissionMode: null, state, reason: null, tool: null, message: null,
    lastAssistantMessage: null, lastEvent: null, promptId: null, transcriptPath: null, createdAt: null,
    updatedAt: '2026-11-23T10:00:00Z', updatedAtMs: Date.parse('2026-11-23T10:00:00Z'), backgroundTasks: 0,
    host: { termProgram: null, windowId: null, claudePid: pid, claudeStartedAt: startedAt, parentPid: null },
  };
}

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cm-live-'));
}

test('processExists', () => {
  assert.equal(processExists(process.pid), true);
  assert.equal(processExists(0), false);
  assert.equal(processExists(-1), false);
  assert.equal(processExists(2 ** 30), false);
});

test('parseStartTimes ignores invalid lines', () => {
  const m = parseStartTimes('12 2026-11-23T10:00:00.1234567Z\r\nbasura\r\n34 no-fecha\r\n\r\n');
  assert.deepEqual([...m], [[12, Date.parse('2026-11-23T10:00:00.123Z')]]);
});

test('processStartTimes: real start time of the current process', { timeout: 30_000 }, async () => {
  const m = await processStartTimes([process.pid, 2 ** 30]);
  assert.ok(m, 'powershell available');
  const expected = Date.now() - process.uptime() * 1000;
  const actual = m.get(process.pid);
  assert.ok(actual !== undefined);
  assert.ok(Math.abs(actual - expected) < 3000, `diferencia ${actual - expected} ms`);
  assert.equal(m.has(2 ** 30), false);
  assert.deepEqual([...(await processStartTimes([]))!], []);
});

test('buildSnapshot: existence, reused PID, no start time and windows', () => {
  const started = '2026-11-23T09:00:00.0000000Z';
  const t = Date.parse(started);
  const alive = new Set([1, 2, 3, 4, 50]);
  const snap = buildSnapshot({
    sessions: [
      rec('same', 'working', 1, started),
      rec('reused', 'idle', 2, started),
      rec('nostart', 'idle', 3, null),
      rec('denied', 'idle', 4, started),
      rec('dead', 'needs_permission', 9, started),
      rec('ended', 'ended', 9, started),
      rec('nopid', 'idle', null),
    ],
    windows: [{ windowId: 'w1', pid: 50 }, { windowId: 'w2', pid: 51 }, { windowId: 'w3', pid: null }],
    exists: (p) => alive.has(p),
    startTimes: new Map([[1, t + 400], [2, t + 60_000], [3, t + 99_999]]),
    checkedAt: 'x',
  });
  assert.deepEqual(snap.sessions, {
    same: { claudePid: 1, alive: true },
    reused: { claudePid: 2, alive: false, deadSince: 'x' },
    nostart: { claudePid: 3, alive: true },
    denied: { claudePid: 4, alive: true },
    dead: { claudePid: 9, alive: false, deadSince: 'x' },
  });
  assert.deepEqual(snap.windows, {
    w1: { pid: 50, alive: true }, w2: { pid: 51, alive: false }, w3: { pid: null, alive: false },
  });
  // Without start times (PowerShell failed): existence only.
  const s2 = buildSnapshot({ sessions: [rec('reused', 'idle', 2, started)], windows: [], exists: () => true, startTimes: null, checkedAt: 'x' });
  assert.equal(s2.sessions.reused.alive, true);
});

test('buildSnapshot: deadSince is kept across cycles and reset if the PID changes', () => {
  const base = { windows: [], exists: () => false, startTimes: null };
  const s1 = buildSnapshot({ ...base, sessions: [rec('d', 'idle', 9)], checkedAt: 't1' });
  assert.equal(s1.sessions.d.deadSince, 't1');
  const s2 = buildSnapshot({ ...base, sessions: [rec('d', 'idle', 9)], checkedAt: 't2', previous: s1 });
  assert.equal(s2.sessions.d.deadSince, 't1');
  // Previous result without deadSince (older version): counts from the previous checkedAt.
  const legacy = { checkedAt: 't0', sessions: { d: { claudePid: 9, alive: false } }, windows: {} };
  assert.equal(buildSnapshot({ ...base, sessions: [rec('d', 'idle', 9)], checkedAt: 't2', previous: legacy }).sessions.d.deadSince, 't0');
  const s3 = buildSnapshot({ ...base, sessions: [rec('d', 'idle', 10)], checkedAt: 't3', previous: s2 });
  assert.equal(s3.sessions.d.deadSince, 't3', 'resume with another process');
});

test('LeaderLock: a single leader, renewal, takeover on abandonment and release', async () => {
  const root = tmpRoot();
  const file = path.join(root, 'state', 'liveness.lock');
  let now = Date.now();
  const live = new Set([100, 200]);
  const opts = { file, staleMs: 120_000, exists: (p: number) => live.has(p), now: () => now };
  const a = new LeaderLock({ ...opts, pid: 100 });
  const b = new LeaderLock({ ...opts, pid: 200 });
  try {
    assert.equal(await a.acquire(), true);
    assert.equal(await b.acquire(), false);
    assert.equal(await a.acquire(), true, 'the owner is still leader');

    // Lock not renewed for more than staleMs: B takes it.
    fs.utimesSync(file, new Date(now - 130_000), new Date(now - 130_000));
    assert.equal(await b.acquire(), true);
    assert.equal(fs.readFileSync(file, 'utf8'), '200');
    assert.equal(await a.acquire(), false);

    // Dead owner: A takes it right away.
    live.delete(200);
    assert.equal(await a.acquire(), true);

    // Only the owner releases it.
    b.releaseSync();
    assert.ok(fs.existsSync(file));
    a.releaseSync();
    assert.ok(!fs.existsSync(file));

    // Empty, recent lock (just created by someone else): not taken.
    fs.writeFileSync(file, '');
    now = fs.statSync(file).mtimeMs;
    assert.equal(await b.acquire(), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('LivenessMonitor: the leader writes liveness.json and purges dead windows; the other does nothing', async () => {
  const root = tmpRoot();
  const paths = monitorPaths({ PROJECTS_MONITOR_ROOT: root });
  fs.mkdirSync(paths.windows, { recursive: true });
  for (const [id, pid] of [['own', 999], ['alive', 50], ['dead', 51]] as const) {
    fs.writeFileSync(path.join(paths.windows, `${id}.json`), JSON.stringify({ windowId: id, pid }));
  }
  fs.writeFileSync(path.join(paths.windows, 'broken.json'), '{');
  const started = '2026-11-23T09:00:00.0000000Z';
  const records = [rec('a', 'working', 1, started), rec('b', 'idle', 2, started)];
  const exists = (p: number) => p === 1 || p === 50 || p === 100 || p === 200;
  const asked: number[][] = [];
  const mk = (pid: number) =>
    new LivenessMonitor({
      paths, records: () => records, ownWindowId: 'own', retentionMinutes: () => 60,
      leader: new LeaderLock({ file: paths.livenessLock, pid, exists }),
      exists,
      startTimes: async (pids) => { asked.push([...pids]); return new Map([[1, Date.parse(started)]]); },
    });
  const leader = mk(100);
  const follower = mk(200);
  try {
    await leader.runCycle();
    assert.equal(leader.isLeader, true);
    assert.deepEqual(asked, [[1]], 'only the start time of existing PIDs is requested');
    const snap = JSON.parse(fs.readFileSync(paths.liveness, 'utf8'));
    assert.deepEqual(snap.sessions, {
      a: { claudePid: 1, alive: true },
      b: { claudePid: 2, alive: false, deadSince: snap.checkedAt },
    });
    assert.deepEqual(
      (await readWindowEntries(paths.windows)).map((w) => w.windowId).sort(),
      ['alive', 'own'],
      'the dead window is deleted; our own never, and the unreadable one is skipped',
    );
    assert.ok(fs.existsSync(path.join(paths.windows, 'broken.json')));

    fs.rmSync(paths.liveness);
    await follower.runCycle();
    assert.equal(follower.isLeader, false);
    assert.ok(!fs.existsSync(paths.liveness));

    leader.dispose();
    await follower.runCycle();
    assert.equal(follower.isLeader, true, 'when the lock is released, another window takes over');
  } finally {
    leader.dispose();
    follower.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
