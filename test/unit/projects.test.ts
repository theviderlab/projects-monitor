import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { projectIconState } from '../../src/core/projects';
import { DisplayState } from '../../src/core/types';

const top = (state: DisplayState) => ({ state, derived: null });
const answered = { state: 'working' as const, derived: 'answered' as const };

test('projectIconState: without timer shows the top session state', () => {
  assert.equal(projectIconState(top('working'), false), 'working');
  assert.equal(projectIconState(top('idle'), false), 'idle');
  assert.equal(projectIconState(undefined, false), undefined);
  assert.equal(projectIconState(null, false), undefined);
});

test('projectIconState: "probably answered" shows the yellow bell, not working (D54)', () => {
  assert.equal(projectIconState(answered, false), 'answered');
});

test('projectIconState: a running timer covers only states that need no attention (D54)', () => {
  for (const s of ['working', 'idle', 'ended'] as const) assert.equal(projectIconState(top(s), true), 'timer');
  assert.equal(projectIconState(undefined, true), 'timer');
});

test('projectIconState: states that may need you win over the timer (D50, D54)', () => {
  for (const s of ['needs_permission', 'needs_answer', 'error', 'stale'] as const) {
    assert.equal(projectIconState(top(s), true), s);
  }
  assert.equal(projectIconState(answered, true), 'answered');
});
