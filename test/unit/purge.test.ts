import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { endedAtMs, IDLE_TIMEOUT_MS } from '../../src/core/derive';
import { LeaderLock } from '../../src/core/leader';
import { LivenessMonitor } from '../../src/core/livenessMonitor';
import { monitorPaths } from '../../src/core/paths';
import { cleanOrphans, deleteSession, purgeCandidates } from '../../src/core/purge';
import { LivenessSnapshot, ReportedState, SessionRecord } from '../../src/core/types';

const NOW = Date.parse('2026-11-23T12:00:00Z');
const MIN = 60_000;

function rec(id: string, state: ReportedState, updatedAtMs: number, pid: number | null = 1): SessionRecord {
  return {
    version: 1, sessionId: id, projectDir: 'C:\\p', projectName: 'p', cwd: null, sessionTitle: null,
    model: null, permissionMode: null, state, reason: null, tool: null, message: null,
    lastAssistantMessage: null, lastEvent: null, promptId: null, transcriptPath: null, createdAt: null,
    updatedAt: new Date(updatedAtMs).toISOString(), updatedAtMs, backgroundTasks: 0,
    host: { termProgram: null, windowId: null, claudePid: pid, claudeStartedAt: null, parentPid: null },
  };
}

function write(paths: ReturnType<typeof monitorPaths>, r: SessionRecord): void {
  fs.mkdirSync(paths.sessions, { recursive: true });
  fs.writeFileSync(path.join(paths.sessions, `${r.sessionId}.json`), JSON.stringify(r));
}

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-purge-'));
  return { root, paths: monitorPaths({ PROJECTS_MONITOR_ROOT: root }) };
}

test('endedAtMs: SessionEnd, dead process (deadSince) and idle without PID', () => {
  const live: LivenessSnapshot = {
    checkedAt: new Date(NOW).toISOString(),
    sessions: {
      dead: { claudePid: 1, alive: false, deadSince: new Date(NOW - 5 * MIN).toISOString() },
      legacy: { claudePid: 1, alive: false },
      alive: { claudePid: 1, alive: true },
    },
    windows: {},
  };
  assert.equal(endedAtMs(rec('e', 'ended', NOW - 3 * MIN), live, NOW), NOW - 3 * MIN);
  assert.equal(endedAtMs(rec('dead', 'idle', NOW - 600 * MIN), live, NOW), NOW - 5 * MIN, 'does not count from updatedAt');
  assert.equal(endedAtMs(rec('legacy', 'idle', NOW - 600 * MIN), live, NOW), NOW, 'without deadSince: checkedAt');
  assert.equal(endedAtMs(rec('alive', 'idle', NOW - 600 * MIN), live, NOW), null);
  assert.equal(endedAtMs(rec('nopid', 'idle', NOW - IDLE_TIMEOUT_MS - 10 * MIN, null), live, NOW), NOW - 10 * MIN);
  assert.equal(endedAtMs(rec('nopid2', 'working', NOW - IDLE_TIMEOUT_MS - 10 * MIN, null), live, NOW), null);
});

test('purgeCandidates honors the retention', () => {
  const records = [rec('old', 'ended', NOW - 61 * MIN), rec('new', 'ended', NOW - 59 * MIN), rec('live', 'idle', NOW - 600 * MIN)];
  assert.deepEqual(purgeCandidates(records, null, NOW, 60 * MIN).map((r) => r.sessionId), ['old']);
  assert.deepEqual(purgeCandidates(records, null, NOW, 0).map((r) => r.sessionId), ['old', 'new']);
});

test('deleteSession deletes what is associated and aborts if the file changed', async () => {
  const { root, paths } = sandbox();
  try {
    const r = rec('s1', 'ended', NOW);
    write(paths, r);
    fs.writeFileSync(path.join(paths.sessions, 's1.lock'), '');
    fs.mkdirSync(paths.notified, { recursive: true });
    fs.mkdirSync(paths.snoozed, { recursive: true });
    fs.writeFileSync(path.join(paths.notified, 's1.abc'), '');
    fs.writeFileSync(path.join(paths.notified, 's10.abc'), '');
    fs.writeFileSync(path.join(paths.snoozed, 's1'), new Date(NOW).toISOString());
    fs.mkdirSync(paths.answered, { recursive: true });
    fs.writeFileSync(path.join(paths.answered, 's1'), r.updatedAt);

    assert.equal(await deleteSession(paths, 's1', 'other-updatedAt'), false);
    assert.ok(fs.existsSync(path.join(paths.sessions, 's1.json')), 'rewritten since the read: not deleted');

    assert.equal(await deleteSession(paths, 's1', r.updatedAt), true);
    assert.deepEqual(fs.readdirSync(paths.sessions), []);
    assert.deepEqual(fs.readdirSync(paths.notified), ['s10.abc'], 'only that session\'s marks');
    assert.deepEqual(fs.readdirSync(paths.snoozed), []);
    assert.deepEqual(fs.readdirSync(paths.answered), []);
    assert.equal(await deleteSession(paths, 'nothing'), true, 'missing: does not fail');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cleanOrphans: locks, tmp and marks without a session, only if old', async () => {
  const { root, paths } = sandbox();
  try {
    write(paths, rec('live', 'idle', NOW));
    fs.mkdirSync(paths.notified, { recursive: true });
    fs.mkdirSync(paths.snoozed, { recursive: true });
    fs.mkdirSync(paths.answered, { recursive: true });
    const files = [
      path.join(paths.sessions, 'live.lock'),
      path.join(paths.sessions, 'gone.lock'),
      path.join(paths.sessions, 'gone.123.tmp'),
      path.join(paths.notified, 'live.k1'),
      path.join(paths.notified, 'gone.k1'),
      path.join(paths.snoozed, 'live'),
      path.join(paths.snoozed, 'gone'),
      path.join(paths.snoozed, 'gone.55.tmp'),
      path.join(paths.answered, 'live'),
      path.join(paths.answered, 'gone'),
    ];
    for (const f of files) fs.writeFileSync(f, '');
    assert.equal(await cleanOrphans(paths, Date.now()), 0, 'recent: nothing');
    const old = new Date(Date.now() - 20 * MIN);
    for (const f of files) fs.utimesSync(f, old, old);
    assert.equal(await cleanOrphans(paths, Date.now()), 6);
    assert.deepEqual(fs.readdirSync(paths.sessions).sort(), ['live.json', 'live.lock']);
    assert.deepEqual(fs.readdirSync(paths.notified), ['live.k1']);
    assert.deepEqual(fs.readdirSync(paths.snoozed), ['live']);
    assert.deepEqual(fs.readdirSync(paths.answered), ['live']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('LivenessMonitor purges expired finished sessions and notifies', async () => {
  const { root, paths } = sandbox();
  try {
    const now = Date.now();
    const records = [
      rec('ended-old', 'ended', now - 120 * MIN),
      rec('ended-new', 'ended', now - 5 * MIN),
      rec('dead-old', 'idle', now - 600 * MIN, 7), // dead process just detected: counts from now
      rec('alive', 'idle', now - 600 * MIN, 1),
    ];
    for (const r of records) write(paths, r);
    let purged = 0;
    const m = new LivenessMonitor({
      paths,
      records: () => records,
      ownWindowId: 'w',
      retentionMinutes: () => 60,
      onPurged: () => purged++,
      leader: new LeaderLock({ file: paths.livenessLock, pid: process.pid }),
      exists: (p) => p === 1 || p === process.pid,
      startTimes: async () => new Map(),
    });
    try {
      await m.runCycle();
    } finally {
      m.dispose();
    }
    assert.equal(purged, 1);
    assert.deepEqual(
      fs.readdirSync(paths.sessions).sort(),
      ['alive.json', 'dead-old.json', 'ended-new.json'],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
