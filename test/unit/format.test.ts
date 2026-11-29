import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { deriveView } from '../../src/core/derive';
import { projectSummary, relativeTime, sessionDescription, sessionDetail, sessionLabel, stateLabel, statusBarText } from '../../src/core/format';
import { formatMessage, S, setTranslator, STATE_LABEL } from '../../src/core/strings';
import { ReportedState, SessionRecord, SessionView } from '../../src/core/types';

const T0 = Date.parse('2026-11-20T14:08:00Z');

function view(id: string, state: ReportedState, extra: Partial<SessionRecord> = {}, ageMs = 0): SessionView {
  const updatedAtMs = T0 - ageMs;
  const rec: SessionRecord = {
    version: 1, sessionId: id, projectDir: 'C:\\p', projectName: 'p', cwd: null, sessionTitle: null,
    model: null, permissionMode: null, state, reason: null, tool: null, message: null,
    lastAssistantMessage: null, lastEvent: null, promptId: null, transcriptPath: null, createdAt: null,
    updatedAt: new Date(updatedAtMs).toISOString(), updatedAtMs, backgroundTasks: 0,
    host: { termProgram: null, windowId: null, claudePid: 1, claudeStartedAt: null, parentPid: null },
    ...extra,
  };
  return deriveView(rec, { nowMs: T0, staleMinutes: 60, liveness: null });
}

test('relativeTime', () => {
  assert.equal(relativeTime(-5), 'now');
  assert.equal(relativeTime(59_999), 'now');
  assert.equal(relativeTime(2 * 60_000), '2m');
  assert.equal(relativeTime(3 * 3600_000 + 1), '3h');
  assert.equal(relativeTime(50 * 3600_000), '2d');
});

test('sessionLabel: title, then detail by state, then short id', () => {
  assert.equal(sessionLabel(view('abcdef1234', 'working', { sessionTitle: 'Fix login' })), 'Fix login');
  assert.equal(sessionLabel(view('abcdef1234', 'needs_permission', { message: 'Claude needs your permission to use Bash: npm test' })),
    'Claude needs your permission to use Bash: npm test');
  assert.equal(sessionLabel(view('abcdef1234', 'needs_permission', { tool: 'Bash' })), 'Bash');
  assert.equal(sessionLabel(view('abcdef1234', 'idle', { lastAssistantMessage: '\n\nDone, señor.\nSecond line' })), 'Done, señor.');
  assert.equal(sessionLabel(view('abcdef1234', 'error', { reason: 'rate_limit' })), 'rate_limit');
  assert.equal(sessionLabel(view('abcdef1234', 'working', { lastAssistantMessage: 'viejo' })), 'Session abcdef12');
  assert.equal(sessionLabel(view('abcdef1234', 'working', { reason: 'compact' })), 'Compacting conversation');
  const long = 'x'.repeat(200);
  assert.equal(sessionLabel(view('a', 'idle', { lastAssistantMessage: long })).length, 80);
});

test('strings: injectable translator with {n}', () => {
  assert.equal(formatMessage('{0} of {1} {2}', 1, 'b'), '1 of b {2}');
  setTranslator((m, ...a) => formatMessage(`[${m}]`, ...a));
  try {
    assert.equal(S.needsYou(2), '[2 needs you]');
    assert.equal(STATE_LABEL.idle, '[Idle]', 'getters: evaluated when used');
  } finally {
    setTranslator(formatMessage);
  }
  assert.equal(STATE_LABEL.idle, 'Idle');
});

test('sessionDescription: state, time and background only in idle', () => {
  assert.equal(sessionDescription(view('a', 'idle', { backgroundTasks: 2 }, 15 * 60_000), T0), 'Idle · 15m · 2 background');
  assert.equal(sessionDescription(view('a', 'working', { backgroundTasks: 2 }), T0), 'Working · now');
  assert.equal(sessionDescription(view('a', 'working', {}, 2 * 3600_000), T0), 'Stale · 2h');
});

test('projectSummary and statusBarText', () => {
  const vs = [view('a', 'needs_answer'), view('b', 'idle'), view('c', 'idle'), view('d', 'ended'), view('e', 'error')];
  assert.equal(projectSummary(vs), '1 needs you · 1 error · 2 idle');
  assert.equal(projectSummary([view('d', 'ended')]), '1 ended');
  assert.equal(statusBarText(vs), '$(bell) 1  $(warning) 1  $(check) 2');
  assert.equal(statusBarText([]), '$(check) 0');
  assert.equal(statusBarText([view('w', 'working')]), '$(sync~spin) 1');
});

test('"Probably answered": description with its name and detail with the request (D52)', () => {
  const rec: SessionRecord = {
    ...view('a', 'needs_permission').record,
    message: 'Claude needs your permission to use Bash: make check',
    host: { termProgram: null, windowId: 'w1', claudePid: 1, claudeStartedAt: null, parentPid: null },
  };
  const v = deriveView(rec, { nowMs: T0, staleMinutes: 60, liveness: null, focusLostAtMs: new Map([['w1', T0 + 1]]) });
  assert.equal(v.derived, 'answered');
  assert.equal(stateLabel(v), S.probablyAnswered);
  assert.equal(sessionDescription(v, T0), `${S.probablyAnswered} · ${S.now}`);
  assert.equal(sessionDetail(v), rec.message);
  assert.equal(stateLabel(view('b', 'working')), STATE_LABEL.working);
});
