import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { deriveView } from '../../src/core/derive';
import {
  chooseTarget, findCodeCli, isInFolders, isSessionInThisWindow, readRegistryEntry,
} from '../../src/core/navigation';
import {
  claimCandidates, claimNotification, FINISHED_MAX_AGE_MS, isFinishedTurn, neutralizeLinks, NOTIFICATION_COMMANDS,
  notificationCandidates, notificationLinks, notificationText, notifyKey, notifyStates, SnoozeStore, staleNotifications,
} from '../../src/core/notify';
import { ReportedState, SessionRecord, SessionView } from '../../src/core/types';

const T0 = Date.parse('2026-11-23T10:00:00Z');

function rec(id: string, state: ReportedState, extra: Partial<SessionRecord> = {}, host: Partial<SessionRecord['host']> = {}): SessionRecord {
  return {
    version: 1, sessionId: id, projectDir: 'C:\\Projects\\demo', projectName: 'demo', cwd: null, sessionTitle: null,
    model: null, permissionMode: null, state, reason: null, tool: null, message: null,
    lastAssistantMessage: null, lastEvent: null, promptId: null, transcriptPath: null, createdAt: null,
    updatedAt: '2026-11-23T09:59:00.1234567Z', updatedAtMs: T0 - 60_000, backgroundTasks: 0,
    host: { termProgram: null, windowId: null, claudePid: 1, claudeStartedAt: null, parentPid: null, ...host },
    ...extra,
  };
}
const view = (r: SessionRecord): SessionView => deriveView(r, { nowMs: T0, staleMinutes: 60, liveness: null });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cm-notify-'));

test('notifyStates ignores unknown values', () => {
  assert.deepEqual([...notifyStates(['needsAnswer', 'bogus', 'error'])], ['needs_answer', 'error']);
});

test('notifyKey changes with the state or the time, not with other fields', () => {
  const a = view(rec('s', 'needs_permission'));
  assert.equal(notifyKey(a), notifyKey(view(rec('s', 'needs_permission', { message: 'other' }))));
  assert.notEqual(notifyKey(a), notifyKey(view(rec('s', 'needs_answer'))));
  assert.notEqual(notifyKey(a), notifyKey(view(rec('s', 'needs_permission', { updatedAt: '2026-11-23T09:59:01Z' }))));
});

test('notificationCandidates: notifyOn states, no derived stale/ended, no snoozed', () => {
  const views = [
    view(rec('perm', 'needs_permission')),
    view(rec('ans', 'needs_answer')),
    view(rec('err', 'error')),
    view(rec('idle', 'idle')),
    view(rec('stale', 'needs_permission', { updatedAtMs: T0 - 2 * 3600_000 })),
    view(rec('snz', 'needs_permission')),
  ];
  const got = notificationCandidates(views, notifyStates(['needsPermission', 'error']), (id) => id === 'snz');
  assert.deepEqual(got.map((v) => v.record.sessionId), ['perm', 'err']);
});

test('isFinishedTurn: only idle from Stop, recent and without derived state (D41)', () => {
  const stop = (extra: Partial<SessionRecord> = {}) => view(rec('s', 'idle', { reason: 'stop', ...extra }));
  assert.equal(isFinishedTurn(stop(), T0), true);
  assert.equal(isFinishedTurn(stop({ backgroundTasks: 2 }), T0), true);
  // Right at the limit yes; a minute later, no (burst when VS Code opens).
  assert.equal(isFinishedTurn(stop({ updatedAtMs: T0 - FINISHED_MAX_AGE_MS }), T0), true);
  assert.equal(isFinishedTurn(stop({ updatedAtMs: T0 - FINISHED_MAX_AGE_MS - 60_000 }), T0), false);
  // Other sources of idle.
  for (const reason of ['startup', 'resume', 'clear', 'compacted', 'idle_prompt', null]) {
    assert.equal(isFinishedTurn(view(rec('s', 'idle', { reason })), T0), false, String(reason));
  }
  // Other states, even if the reason says stop.
  assert.equal(isFinishedTurn(view(rec('s', 'working', { reason: 'stop' })), T0), false);
  // Dead process: derived ended.
  const gone = deriveView(rec('s', 'idle', { reason: 'stop' }), {
    nowMs: T0,
    staleMinutes: 60,
    liveness: { checkedAt: '', sessions: { s: { claudePid: 1, alive: false } }, windows: {} },
  });
  assert.equal(isFinishedTurn(gone, T0), false);
});

test('notificationCandidates: adds the turn ends the predicate accepts, honoring the snooze', () => {
  const views = [
    view(rec('perm', 'needs_permission')),
    view(rec('done', 'idle', { reason: 'stop' })),
    view(rec('other', 'idle', { reason: 'stop', projectName: 'other' })),
    view(rec('snz', 'idle', { reason: 'stop' })),
    view(rec('start', 'idle', { reason: 'startup' })),
  ];
  const finished = (v: SessionView) => isFinishedTurn(v, T0) && v.record.projectName === 'demo';
  const got = notificationCandidates(views, notifyStates(['needsPermission']), (id) => id === 'snz', finished);
  assert.deepEqual(got.map((v) => v.record.sessionId), ['perm', 'done']);
  // With no states in notifyOn, the turn ends still come out.
  assert.deepEqual(notificationCandidates(views, new Set(), () => false, finished).map((v) => v.record.sessionId), ['done', 'snz']);
  // Without a predicate, no idle.
  assert.deepEqual(notificationCandidates(views, notifyStates(['needsPermission']), () => false).map((v) => v.record.sessionId), ['perm']);
});

test('notificationLinks: one command: link per action, with the session_id as JSON argument (D53)', () => {
  const md = notificationLinks('abc-123', { go: 'Go', snooze: 'Snooze', dismiss: 'Dismiss' });
  const arg = encodeURIComponent(JSON.stringify(['abc-123']));
  assert.equal(
    md,
    `[Go](command:${NOTIFICATION_COMMANDS.go}?${arg}) · [Snooze](command:${NOTIFICATION_COMMANDS.snooze}?${arg})` +
      ` · [Dismiss](command:${NOTIFICATION_COMMANDS.dismiss}?${arg})`,
  );
});

test('notificationText: project in the title; links first in the message and the rest at the end (D53)', () => {
  const got = notificationText('demo', '[Go](command:x)', 'Needs permission — see [a](command:y)');
  assert.deepEqual(got, { title: 'demo', message: '[Go](command:x) — Needs permission — see [a] (command:y)' });
});

test('neutralizeLinks: the session text never forms a link', () => {
  assert.equal(neutralizeLinks('see [this](command:workbench.action.quit)'), 'see [this] (command:workbench.action.quit)');
  assert.equal(neutralizeLinks('a[0] (b)'), 'a[0] (b)');
});

test('staleNotifications: closes if the session left the candidates or the block changed (D53)', () => {
  const perm = view(rec('perm', 'needs_permission'));
  const err = view(rec('err', 'error'));
  const open = new Map([
    ['perm', notifyKey(perm)],
    ['err', notifyKey(err)],
    ['gone', 'k'],
  ]);
  // `err` has a new block (another time): the old alert no longer applies.
  const errNew = view(rec('err', 'error', { updatedAt: '2026-11-23T09:59:30Z' }));
  assert.deepEqual(staleNotifications(open, [perm, errNew]).sort(), ['err', 'gone']);
  assert.deepEqual(staleNotifications(open, [perm, err]), ['gone']);
  assert.deepEqual(staleNotifications(new Map(), [perm]), []);
});

test('claimNotification: once per key, across "windows", and cleans old keys', async () => {
  const dir = path.join(tmp(), 'notified');
  try {
    assert.equal(await claimNotification(dir, 's1', 'k1'), true);
    assert.equal(await claimNotification(dir, 's1', 'k1'), false);
    // Two windows at once: only one wins.
    const both = await Promise.all([claimNotification(dir, 's1', 'k2'), claimNotification(dir, 's1', 'k2')]);
    assert.deepEqual(both.sort(), [false, true]);
    assert.equal(await claimNotification(dir, 's2', 'k1'), true);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['s1.k2', 's2.k1']);
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});

test('claimCandidates: this window\'s sessions are claimed without notifying and another window does not notify them either', async () => {
  const dir = path.join(tmp(), 'notified');
  try {
    const own = view(rec('own', 'needs_permission', {}, { windowId: 'A' }));
    const other = view(rec('other', 'needs_answer', {}, { windowId: 'B' }));
    const inA = (v: SessionView) => v.record.host.windowId === 'A';
    const inB = (v: SessionView) => v.record.host.windowId === 'B';
    const shownInA = await claimCandidates(dir, [own, other], inA);
    assert.deepEqual(shownInA.map((v) => v.record.sessionId), ['other']);
    assert.deepEqual(fs.readdirSync(dir).length, 2, 'both claimed');
    // The user switches to window B: nothing new to notify.
    assert.deepEqual(await claimCandidates(dir, [own, other], inB), []);
    // A new block in A's session, with B focused: notified.
    const again = view(rec('own', 'needs_permission', { updatedAt: '2026-11-23T09:59:30Z' }, { windowId: 'A' }));
    assert.deepEqual((await claimCandidates(dir, [again], inB)).map((v) => v.record.sessionId), ['own']);
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});

test('SnoozeStore: shared by file and with expiry', async () => {
  const dir = path.join(tmp(), 'snoozed');
  let now = T0;
  try {
    const a = new SnoozeStore(dir, () => now);
    const b = new SnoozeStore(dir, () => now);
    await a.snooze('s1', 30);
    assert.equal(a.isSnoozed('s1'), true);
    assert.equal(b.isSnoozed('s1'), false, 'b has not re-read yet');
    await b.load();
    assert.equal(b.isSnoozed('s1'), true);
    assert.equal(b.snoozedUntil('s1'), T0 + 30 * 60_000);
    now = T0 + 31 * 60_000;
    assert.equal(b.isSnoozed('s1'), false);
    await b.load();
    assert.deepEqual(fs.readdirSync(dir), [], 'expired ones are deleted');
    await a.snooze('s2', 5);
    await a.unsnooze('s2');
    assert.equal(a.isSnoozed('s2'), false);
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});

test('isInFolders', () => {
  assert.ok(isInFolders('C:\\Projects\\demo', ['c:\\projects\\demo\\']));
  assert.ok(isInFolders('C:\\Projects\\demo\\sub', ['C:\\Projects\\demo']));
  assert.ok(!isInFolders('C:\\Projects\\demo2', ['C:\\Projects\\demo']));
  assert.ok(isInFolders('D:\\x', ['D:\\']));
});

test('isSessionInThisWindow: windowId wins; then parentPid; then folder', () => {
  const w = { windowId: 'w1', extensionHostPid: 500, folders: ['C:\\Projects\\demo'] };
  assert.equal(isSessionInThisWindow(rec('a', 'idle', {}, { windowId: 'w1' }), w), true);
  assert.equal(isSessionInThisWindow(rec('a', 'idle', {}, { windowId: 'w2', parentPid: 500 }), w), false, 'windowId of another window');
  assert.equal(isSessionInThisWindow(rec('a', 'idle', { projectDir: 'C:\\other' }, { parentPid: 500 }), w), true);
  assert.equal(isSessionInThisWindow(rec('a', 'idle', {}, { parentPid: 9 }), w), true, 'by folder');
  assert.equal(isSessionInThisWindow(rec('a', 'idle', { projectDir: 'C:\\other' }), w), false);
});

test('chooseTarget: live registry → workspace or folder; otherwise, projectDir', () => {
  const r = rec('a', 'idle');
  const entry = { windowId: 'w', pid: 1, workspaceFile: 'C:\\ws\\demo.code-workspace', folders: ['C:\\Projects\\demo'] };
  assert.deepEqual(chooseTarget(r, entry, true), { path: 'C:\\ws\\demo.code-workspace', source: 'registry' });
  assert.deepEqual(chooseTarget(r, { ...entry, workspaceFile: null }, true), { path: 'C:\\Projects\\demo', source: 'registry' });
  assert.deepEqual(chooseTarget(r, entry, false), { path: 'C:\\Projects\\demo', source: 'projectDir' });
  assert.deepEqual(chooseTarget(r, null, false), { path: 'C:\\Projects\\demo', source: 'projectDir' });
  assert.equal(chooseTarget(rec('a', 'idle', { projectDir: null }), null, false), null);
});

test('readRegistryEntry: validates id and fields', async () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'w1.json'), JSON.stringify({ pid: 7, workspaceFile: null, folders: ['C:\\a', 3] }));
    assert.deepEqual(await readRegistryEntry(dir, 'w1'), { windowId: 'w1', pid: 7, workspaceFile: null, folders: ['C:\\a'] });
    assert.equal(await readRegistryEntry(dir, 'nope'), null);
    assert.equal(await readRegistryEntry(dir, '..\\w1'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('findCodeCli: layout with commit folder, classic layout and nothing', () => {
  const install = 'C:\\VS Code';
  const have = (set: string[]) => (p: string) => set.includes(p);
  assert.equal(
    findCodeCli(`${install}\\8a14f0cc1b\\resources\\app`, `${install}\\Code.exe`, have([`${install}\\bin\\code.cmd`])),
    `${install}\\bin\\code.cmd`,
  );
  assert.equal(
    findCodeCli(`${install}\\resources\\app`, 'C:\\elsewhere\\node.exe', have([`${install}\\bin\\code-insiders.cmd`])),
    `${install}\\bin\\code-insiders.cmd`,
  );
  assert.equal(findCodeCli(`${install}\\resources\\app`, `${install}\\Code.exe`, have([])), null);
});
