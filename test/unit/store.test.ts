import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { monitorPaths } from '../../src/core/paths';
import { SessionStore } from '../../src/core/store';

function session(id: string, state: string, updatedAt = new Date().toISOString()): string {
  return JSON.stringify({ version: 1, sessionId: id, projectDir: 'C:\\p', state, updatedAt, host: { claudePid: 10 } });
}

function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (cond()) { clearInterval(iv); resolve(); }
      else if (Date.now() - t0 > timeoutMs) { clearInterval(iv); reject(new Error('timeout')); }
    }, 20);
  });
}

test('SessionStore: creates directories, loads, watches changes and applies liveness', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-store-'));
  const paths = monitorPaths({ PROJECTS_MONITOR_ROOT: root });
  const store = new SessionStore({ paths, staleMinutes: () => 60, pollIntervalMs: () => 2000, debounceMs: 30 });
  let changes = 0;
  store.onDidChange(() => changes++);
  try {
    await store.start();
    assert.ok(fs.existsSync(paths.sessions) && fs.existsSync(paths.state));
    assert.equal(store.views.length, 0);
    assert.ok(changes >= 1);

    fs.writeFileSync(path.join(paths.sessions, 'a.json'), session('a', 'working'));
    fs.writeFileSync(path.join(paths.sessions, 'a.99.tmp'), '{');
    await waitFor(() => store.views.length === 1);
    assert.equal(store.views[0].state, 'working');

    // Atomic write like the reporter's.
    fs.writeFileSync(path.join(paths.sessions, 'a.1.tmp'), session('a', 'needs_permission'));
    fs.renameSync(path.join(paths.sessions, 'a.1.tmp'), path.join(paths.sessions, 'a.json'));
    await waitFor(() => store.views[0]?.state === 'needs_permission');

    fs.writeFileSync(paths.liveness, JSON.stringify({
      checkedAt: new Date().toISOString(), sessions: { a: { claudePid: 10, alive: false } }, windows: {},
    }));
    await waitFor(() => store.views[0]?.state === 'ended');
    assert.equal(store.views[0].derived, 'process_gone');

    fs.rmSync(path.join(paths.sessions, 'a.json'));
    await waitFor(() => store.views.length === 0);
    assert.equal(store.isPolling, false);
  } finally {
    store.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SessionStore: recompute applies staleMinutes without re-reading', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-store-'));
  const paths = monitorPaths({ PROJECTS_MONITOR_ROOT: root });
  fs.mkdirSync(paths.sessions, { recursive: true });
  fs.writeFileSync(path.join(paths.sessions, 'b.json'), session('b', 'working', new Date(Date.now() - 5 * 60_000).toISOString()));
  let stale = 60;
  const store = new SessionStore({ paths, staleMinutes: () => stale, pollIntervalMs: () => 2000 });
  try {
    await store.start();
    assert.equal(store.views[0].state, 'working');
    stale = 1;
    store.recompute();
    assert.equal(store.views[0].state, 'stale');
  } finally {
    store.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SessionStore: "probably answered" persists with the mark even without focusLostAt (D52)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-store-'));
  const paths = monitorPaths({ PROJECTS_MONITOR_ROOT: root });
  const t0 = Date.now() - 10_000;
  const write = (updatedAtMs: number) =>
    fs.writeFileSync(path.join(paths.sessions, 'a.json'), JSON.stringify({
      version: 1, sessionId: 'a', projectDir: 'C:\p', state: 'needs_permission',
      updatedAt: new Date(updatedAtMs).toISOString(), host: { claudePid: 10, windowId: 'w1' },
    }));
  let lost = new Map([['w1', t0 + 1000]]);
  const opts = { paths, staleMinutes: () => 60, pollIntervalMs: () => 2000, debounceMs: 30, focusLostAtMs: () => lost };
  const first = new SessionStore(opts);
  const markFile = path.join(paths.answered, 'a');
  try {
    fs.mkdirSync(paths.sessions, { recursive: true });
    write(t0);
    await first.start();
    assert.equal(first.views[0].derived, 'answered');
    await waitFor(() => fs.existsSync(markFile));
    assert.equal(fs.readFileSync(markFile, 'utf8'), new Date(t0).toISOString());
    first.dispose();

    // The window reloaded: its registry entry no longer has focusLostAt. Still yellow.
    lost = new Map();
    const second = new SessionStore(opts);
    try {
      await second.start();
      assert.equal(second.views[0].derived, 'answered');
      // A new request (another updatedAt) invalidates the mark: back to red.
      write(t0 + 5000);
      await second.reload();
      assert.equal(second.views[0].state, 'needs_permission');
    } finally {
      second.dispose();
    }
  } finally {
    first.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SessionStore: a request in the focused window is born "answered" and the mark keeps it (D52)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-store-'));
  const paths = monitorPaths({ PROJECTS_MONITOR_ROOT: root });
  const t0 = Date.now() - 10_000;
  fs.mkdirSync(paths.sessions, { recursive: true });
  fs.writeFileSync(path.join(paths.sessions, 'a.json'), JSON.stringify({
    version: 1, sessionId: 'a', projectDir: 'C:\\p', state: 'needs_permission',
    updatedAt: new Date(t0).toISOString(), host: { claudePid: 10, windowId: 'w1' },
  }));
  let since = new Map([['w1', t0 - 60_000]]);
  const store = new SessionStore({
    paths, staleMinutes: () => 60, pollIntervalMs: () => 2000, debounceMs: 30, focusedSinceMs: () => since,
  });
  try {
    await store.start();
    assert.equal(store.views[0].derived, 'answered');
    await waitFor(() => fs.existsSync(path.join(paths.answered, 'a')));
    // The window gains focus again (later focusChangedAt): it does not go back to red.
    since = new Map([['w1', t0 + 1000]]);
    store.recompute();
    assert.equal(store.views[0].derived, 'answered');
  } finally {
    store.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
