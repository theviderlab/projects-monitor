import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import { isSessionFileName, parseSession, readSessionsDir } from '../../src/core/sessions';

const FIXTURES = path.resolve(__dirname, '../../../test/fixtures/sessions');

test('readSessionsDir: reads the valid ones, reports the invalid ones and ignores .tmp/.lock', async () => {
  const { sessions, invalid } = await readSessionsDir(FIXTURES);
  assert.deepEqual(
    sessions.map((s) => s.sessionId),
    ['s-ended', 's-idle', 's-perm', 's-working'],
  );
  assert.deepEqual(invalid, ['s-corrupt.json', 's-future.json', 's-mismatch.json']);
});

test('readSessionsDir: missing directory = empty', async () => {
  const r = await readSessionsDir(path.join(FIXTURES, 'no-such-dir'));
  assert.deepEqual(r, { sessions: [], invalid: [] });
});

test('parseSession: normalizes fields, keeps UTF-8 and host', async () => {
  const { sessions } = await readSessionsDir(FIXTURES);
  const s = sessions.find((x) => x.sessionId === 's-perm')!;
  assert.equal(s.state, 'needs_permission');
  assert.equal(s.projectName, 'demo ñ');
  assert.equal(s.lastAssistantMessage, 'Running the tests… 🚀');
  assert.equal(s.updatedAtMs, Date.parse('2026-11-20T14:07:43.981Z'));
  assert.equal(s.host.claudePid, 1234);
  assert.equal(s.host.windowId, '3f2b9c1e6a4d4e8f9b1a7c5d2e0f8a61');
  assert.equal(s.sessionTitle, null);

  const w = sessions.find((x) => x.sessionId === 's-working')!;
  assert.equal(w.host.windowId, null);
  assert.equal(w.host.parentPid, null);
  assert.equal(w.message, null);
});

test('parseSession: BOM, missing version and invalid backgroundTasks', () => {
  const s = parseSession('﻿' + JSON.stringify({ sessionId: 'a', state: 'idle', updatedAt: '2026-01-01T00:00:00Z', backgroundTasks: -3 }));
  assert.ok(s);
  assert.equal(s.version, 1);
  assert.equal(s.backgroundTasks, 0);
});

test('parseSession: rejects invalid state, date or id', () => {
  const base = { sessionId: 'a', state: 'idle', updatedAt: '2026-01-01T00:00:00Z' };
  assert.ok(parseSession(JSON.stringify(base)));
  assert.equal(parseSession(JSON.stringify({ ...base, state: 'stale' })), null, 'the reporter does not write stale');
  assert.equal(parseSession(JSON.stringify({ ...base, state: 'bogus' })), null);
  assert.equal(parseSession(JSON.stringify({ ...base, updatedAt: 'ayer' })), null);
  assert.equal(parseSession(JSON.stringify({ ...base, sessionId: '..\\x' })), null);
  assert.equal(parseSession(JSON.stringify({ ...base, version: 0 })), null);
  assert.equal(parseSession('[1,2]'), null);
  assert.equal(parseSession(''), null);
  // Without sessionId in the content, the one from the file name is used.
  assert.equal(parseSession(JSON.stringify({ state: 'idle', updatedAt: base.updatedAt }), 'from-file')?.sessionId, 'from-file');
});

test('isSessionFileName', () => {
  assert.ok(isSessionFileName('abc.json'));
  assert.ok(!isSessionFileName('abc.123.tmp'));
  assert.ok(!isSessionFileName('abc.lock'));
});
