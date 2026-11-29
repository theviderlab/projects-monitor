import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { deriveView } from '../../src/core/derive';
import {
  InterruptDetector,
  isTranscriptPath,
  lastConversationEntry,
  readLastConversationEntry,
} from '../../src/core/transcript';
import { ReportedState, SessionRecord } from '../../src/core/types';

const T = (s: number) => new Date(Date.parse('2026-11-23T12:00:00Z') + s * 1000).toISOString();

const user = (text: string, ts: string, extra: object = {}) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, timestamp: ts, ...extra });
const assistant = (ts: string) =>
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x' }] }, timestamp: ts });
const meta = [
  JSON.stringify({ type: 'ai-title', title: 'x' }),
  JSON.stringify({ type: 'last-prompt', lastPrompt: 'x' }),
  JSON.stringify({ type: 'cost-state' }),
];

test('lastConversationEntry: skips metadata, sidechain and broken lines', () => {
  const e = lastConversationEntry([
    assistant(T(1)),
    user('[Request interrupted by user for tool use]', T(2)),
    ...meta,
    user('subagente', T(3), { isSidechain: true }),
    '{"type": "user", "trunc',
    '',
  ]);
  assert.deepEqual(e, { type: 'user', timestampMs: Date.parse(T(2)), interrupted: true });
  assert.equal(lastConversationEntry([user('[Request interrupted by user]', T(1)), assistant(T(2))])!.interrupted, false);
  assert.equal(lastConversationEntry([user('hola', T(1))])!.interrupted, false);
  const str = JSON.stringify({ type: 'user', message: { content: '[Request interrupted by user]' }, timestamp: T(1) });
  assert.equal(lastConversationEntry([str])!.interrupted, true, 'content as a string');
  assert.equal(lastConversationEntry(meta), null);
});

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cm-tr-'));
}

test('readLastConversationEntry: huge lines at the end and missing file', async () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 's.jsonl');
    const huge = JSON.stringify({ type: 'api-request-blob', data: 'x'.repeat(300 * 1024) });
    fs.writeFileSync(file, [assistant(T(1)), user('[Request interrupted by user]', T(2)), huge, ...meta, ''].join('\n'));
    const e = await readLastConversationEntry(file);
    assert.equal(e?.interrupted, true);
    assert.equal(await readLastConversationEntry(path.join(dir, 'no.jsonl')), null);
    fs.writeFileSync(file, '');
    assert.equal(await readLastConversationEntry(file), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('InterruptDetector: mark after updatedAt; cache; does not read if the file is older', async () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 's.jsonl');
    fs.writeFileSync(file, [assistant(T(1)), user('[Request interrupted by user for tool use]', T(10))].join('\n'));
    let reads = 0;
    const d = new InterruptDetector(async (f) => {
      reads++;
      return readLastConversationEntry(f);
    });
    fs.utimesSync(file, new Date(T(30)), new Date(T(30))); // independent of the real clock
    const mtime = fs.statSync(file).mtimeMs;
    assert.equal(await d.check('s', file, Date.parse(T(5))), true);
    assert.equal(await d.check('s', file, Date.parse(T(5))), true);
    assert.equal(reads, 1, 'cache');
    assert.equal(await d.check('s', file, Date.parse(T(20))), false, 'an event after the mark cancels it');
    assert.equal(await d.check('s', file, mtime + 1000), false);
    assert.equal(reads, 2, 'transcript older than updatedAt: not read');
    assert.equal(await d.check('s', path.join(dir, 'no.jsonl'), 0), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isTranscriptPath', () => {
  assert.ok(isTranscriptPath('C:\\Users\\u\\.claude\\projects\\x\\s.jsonl'));
  assert.ok(!isTranscriptPath('relativo.jsonl'));
  assert.ok(!isTranscriptPath('C:\\x\\s.json'));
  assert.ok(!isTranscriptPath(null));
});

function rec(state: ReportedState): SessionRecord {
  return {
    version: 1, sessionId: 's', projectDir: null, projectName: null, cwd: null, sessionTitle: null,
    model: null, permissionMode: null, state, reason: null, tool: null, message: null,
    lastAssistantMessage: null, lastEvent: null, promptId: null, transcriptPath: null, createdAt: null,
    updatedAt: T(0), updatedAtMs: Date.parse(T(0)), backgroundTasks: 0,
    host: { termProgram: null, windowId: null, claudePid: 1, claudeStartedAt: null, parentPid: null },
  };
}

test('deriveView: interrupted → idle; does not affect idle or ended; dead process wins', () => {
  const ctx = { nowMs: Date.parse(T(60)), staleMinutes: 60, liveness: null, interrupted: new Set(['s']) };
  assert.deepEqual(
    [deriveView(rec('needs_permission'), ctx).state, deriveView(rec('needs_permission'), ctx).derived],
    ['idle', 'interrupted'],
  );
  assert.equal(deriveView(rec('working'), ctx).state, 'idle');
  assert.equal(deriveView(rec('idle'), ctx).derived, null);
  assert.equal(deriveView(rec('ended'), ctx).state, 'ended');
  const dead = { ...ctx, liveness: { checkedAt: T(50), sessions: { s: { claudePid: 1, alive: false } }, windows: {} } };
  assert.equal(deriveView(rec('working'), dead).derived, 'process_gone');
});
