import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  addEntry,
  editEntry,
  emptyManual,
  entriesFor,
  formatElapsed,
  formatHoursMinutes,
  formatLocalDateTime,
  ManualData,
  ManualFileError,
  mergeProjectNames,
  needsStopConfirm,
  orderProjectChoices,
  parseLocalTime,
  parseManual,
  projectsWithEntries,
  readManual,
  runningEntries,
  runningFor,
  serializeManual,
  startTimer,
  stopTimerEntry,
  updateManual,
  validateSpan,
} from '../../src/core/manualTime';
import { FileLockBusyError, withFileLock } from '../../src/core/fileLock';
import { monitorPaths } from '../../src/core/paths';

const MIN = 60_000;
const HOUR = 60 * MIN;
/** Local time: the tests do not depend on the machine's time zone. */
const local = (y: number, mo: number, d: number, h: number, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const T0 = local(2026, 11, 26, 10);

function tmpPaths() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-manual-'));
  return monitorPaths({ PROJECTS_MONITOR_ROOT: root });
}

function data(...entries: Array<Partial<ManualData['entries'][number]> & { project: string; start: string }>): ManualData {
  const m = emptyManual();
  entries.forEach((e, i) =>
    m.entries.push({ id: `e${i}`, end: null, note: null, createdAt: e.start, updatedAt: e.start, ...e }),
  );
  return m;
}

const iso = (ms: number) => new Date(ms).toISOString();

// --- File ------------------------------------------------------------------------------

test('parseManual: reads valid entries, with BOM, and keeps the ones it does not understand', () => {
  const text =
    '﻿' +
    JSON.stringify({
      version: 1,
      entries: [
        { id: 'a', project: 'wp', start: iso(T0), end: iso(T0 + HOUR), note: 'Call', createdAt: 'x', updatedAt: 'y' },
        { id: 'b', project: 'ap', start: iso(T0), end: null, note: null },
        { id: 'c', project: 'bad', start: 'not a date' },
        'garbage',
      ],
    });
  const m = parseManual(text);
  assert.deepEqual(m.entries.map((e) => e.id), ['a', 'b']);
  assert.equal(m.entries[0].note, 'Call');
  assert.equal(m.entries[1].end, null);
  assert.equal(m.unknown.length, 2);
  const back = JSON.parse(serializeManual(m));
  assert.equal(back.version, 1);
  assert.equal(back.entries.length, 4, 'unknown entries are rewritten as is');
  assert.deepEqual(back.entries[2], { id: 'c', project: 'bad', start: 'not a date' });
});

test('parseManual: invalid JSON or a later version throw ManualFileError', () => {
  assert.throws(() => parseManual('{ nope'), (e: unknown) => e instanceof ManualFileError && e.reason === 'unreadable');
  assert.throws(() => parseManual('[]'), (e: unknown) => e instanceof ManualFileError && e.reason === 'unreadable');
  assert.throws(
    () => parseManual('{"version":2,"entries":[]}'),
    (e: unknown) => e instanceof ManualFileError && e.reason === 'version',
  );
  assert.deepEqual(parseManual('{"version":1}').entries, []);
});

test('readManual: a missing file is an empty file', async () => {
  const p = tmpPaths();
  assert.deepEqual(await readManual(p.timeManual), emptyManual());
});

test('updateManual: does not rewrite an unreadable file', async () => {
  const p = tmpPaths();
  fs.mkdirSync(p.time, { recursive: true });
  fs.writeFileSync(p.timeManual, '{ broken');
  await assert.rejects(
    updateManual(p.timeManual, p.timeManualLock, (m) => ({ result: startTimer(m, 'a', T0), write: true })),
    ManualFileError,
  );
  assert.equal(fs.readFileSync(p.timeManual, 'utf8'), '{ broken');
  assert.ok(!fs.existsSync(p.timeManualLock), 'releases the lock even if it fails');
});

test('updateManual: concurrent writes do not overwrite each other (lock + re-read)', async () => {
  const p = tmpPaths();
  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      updateManual(p.timeManual, p.timeManualLock, (m) => ({
        result: addEntry(m, { project: `p${i}`, startMs: T0, endMs: T0 + HOUR, note: null }, T0),
        write: true,
      })),
    ),
  );
  const m = await readManual(p.timeManual);
  assert.equal(m.entries.length, 8);
  assert.ok(!fs.existsSync(p.timeManualLock));
  const raw = fs.readFileSync(p.timeManual);
  assert.notEqual(raw[0], 0xef, 'UTF-8 without BOM');
});

test('updateManual: no changes, no write', async () => {
  const p = tmpPaths();
  await updateManual(p.timeManual, p.timeManualLock, () => ({ result: null, write: false }));
  assert.ok(!fs.existsSync(p.timeManual));
});

test('fileLock: an abandoned lock (> 10 s) is taken; a valid one waits and times out', async () => {
  const p = tmpPaths();
  fs.mkdirSync(p.time, { recursive: true });
  fs.writeFileSync(p.timeManualLock, '1');
  const old = new Date(Date.now() - 11_000);
  fs.utimesSync(p.timeManualLock, old, old);
  assert.equal(await withFileLock(p.timeManualLock, async () => 'ok'), 'ok');
  assert.ok(!fs.existsSync(p.timeManualLock));

  fs.writeFileSync(p.timeManualLock, '1');
  await assert.rejects(withFileLock(p.timeManualLock, async () => 'never', { timeoutMs: 150 }), FileLockBusyError);
  assert.ok(fs.existsSync(p.timeManualLock), 'does not delete someone else\'s lock');
});

// --- Timer -----------------------------------------------------------------------------

test('startTimer: several at once, one per project; starting another project stops nothing (D47)', () => {
  const m = emptyManual();
  assert.equal(startTimer(m, 'globex', T0, { id: 'a' })!.id, 'a');
  assert.equal(startTimer(m, 'acme-store', T0 + HOUR, { id: 'b' })!.id, 'b');
  assert.equal(m.entries.find((e) => e.id === 'a')!.end, null, 'the first one keeps running');
  assert.deepEqual(runningEntries(m).map((e) => e.id), ['a', 'b']);
});

test('startTimer: a project with a running timer does not start another (case-insensitive)', () => {
  const m = emptyManual();
  startTimer(m, 'Globex', T0, { id: 'a' });
  assert.equal(startTimer(m, ' globex ', T0 + MIN, { id: 'b' }), null);
  assert.equal(m.entries.length, 1);
});

test('stopTimerEntry: stops only that one, at the Stop at… time; the others keep running', () => {
  const m = data(
    { id: 'old', project: 'a', start: iso(T0 - 8 * HOUR) },
    { id: 'other', project: 'b', start: iso(T0 - HOUR) },
  );
  const r = stopTimerEntry(m, 'old', T0, T0 - 6 * HOUR)!;
  assert.equal(r.outcome, 'stopped');
  assert.equal(r.entry.end, iso(T0 - 6 * HOUR));
  assert.equal(m.entries.find((e) => e.id === 'old')!.end, iso(T0 - 6 * HOUR));
  assert.equal(m.entries.find((e) => e.id === 'other')!.end, null);
});

test('stopTimerEntry: less than a minute is discarded; one already stopped or deleted gives null', () => {
  const m = data({ id: 'x', project: 'a', start: iso(T0) }, { id: 'y', project: 'b', start: iso(T0), end: iso(T0 + HOUR) });
  assert.equal(stopTimerEntry(m, 'x', T0 + 30_000)!.outcome, 'discarded');
  assert.deepEqual(m.entries.map((e) => e.id), ['y']);
  assert.equal(stopTimerEntry(m, 'x', T0 + HOUR), null);
  assert.equal(stopTimerEntry(m, 'y', T0 + 2 * HOUR), null, 'a closed entry is not stopped again');
});

test('Criterion 3: started, VS Code closed and stopped an hour later adds one hour', async () => {
  const p = tmpPaths();
  const { result: started } = await updateManual(p.timeManual, p.timeManualLock, (m) => ({
    result: startTimer(m, 'a', T0),
    write: true,
  }));
  // Another "run": only the file is left.
  const { result } = await updateManual(p.timeManual, p.timeManualLock, (m) => ({
    result: stopTimerEntry(m, started!.id, T0 + HOUR),
    write: true,
  }));
  assert.equal(result!.outcome, 'stopped');
  const e = (await readManual(p.timeManual)).entries[0];
  assert.equal(Date.parse(e.end!) - Date.parse(e.start), HOUR);
});

test('runningEntries and runningFor: oldest to newest; per project', () => {
  const m = data(
    { id: 'b', project: 'b', start: iso(T0 + MIN) },
    { id: 'a', project: 'a', start: iso(T0) },
    { id: 'c', project: 'c', start: iso(T0 + 2 * MIN), end: iso(T0 + 3 * MIN) },
  );
  assert.deepEqual(runningEntries(m).map((e) => e.id), ['a', 'b']);
  assert.equal(runningFor(m, 'B')!.id, 'b');
  assert.equal(runningFor(m, 'c'), null, 'a closed entry is not running');
  assert.deepEqual(runningEntries(emptyManual()), []);
});

test('editEntry: a running timer does not move to a project that already has one', () => {
  const m = data({ id: 'a', project: 'a', start: iso(T0) }, { id: 'b', project: 'b', start: iso(T0) });
  assert.equal(editEntry(m, 'a', { kind: 'project', project: 'B' }, T0 + HOUR), 'invalid');
  assert.equal(editEntry(m, 'a', { kind: 'project', project: 'c' }, T0 + HOUR), 'ok');
  // A closed entry can move to a project with a running timer.
  m.entries.push({ id: 'd', project: 'd', start: iso(T0 - HOUR), end: iso(T0), note: null, createdAt: '', updatedAt: '' });
  assert.equal(editEntry(m, 'd', { kind: 'project', project: 'b' }, T0 + HOUR), 'ok');
});

// --- Queries and editing ---------------------------------------------------------------

test('entriesFor and projectsWithEntries: case-insensitive, most recent first', () => {
  const m = data(
    { id: 'a', project: 'WP', start: iso(T0) },
    { id: 'b', project: 'wp', start: iso(T0 + HOUR), end: iso(T0 + 2 * HOUR) },
    { id: 'c', project: 'globex', start: iso(T0 - HOUR), end: iso(T0) },
  );
  assert.deepEqual(entriesFor(m, 'Wp').map((e) => e.id), ['b', 'a']);
  assert.deepEqual(projectsWithEntries(m), ['globex', 'WP']);
  assert.deepEqual(mergeProjectNames(['A', 'b'], ['a', ' c ', '']), ['A', 'b', 'c']);
});

test('addEntry: trims the note', () => {
  const m = emptyManual();
  const e = addEntry(m, { project: ' wp ', startMs: T0, endMs: T0 + HOUR, note: '  Client\n call ' }, T0 + 2 * HOUR);
  assert.equal(e.project, 'wp');
  assert.equal(e.note, 'Client call');
  assert.equal(addEntry(m, { project: 'wp', startMs: T0, endMs: T0 + HOUR, note: '   ' }, T0).note, null);
});

test('editEntry: start, end, note, project and deletion', () => {
  const now = T0 + 5 * HOUR;
  const m = data({ id: 'a', project: 'wp', start: iso(T0), end: iso(T0 + HOUR) });
  assert.equal(editEntry(m, 'a', { kind: 'start', ms: T0 - HOUR }, now), 'ok');
  assert.equal(m.entries[0].start, iso(T0 - HOUR));
  assert.equal(m.entries[0].updatedAt, iso(now));
  assert.equal(editEntry(m, 'a', { kind: 'end', ms: T0 + 2 * HOUR }, now), 'ok');
  assert.equal(editEntry(m, 'a', { kind: 'note', note: ' hi ' }, now), 'ok');
  assert.equal(m.entries[0].note, 'hi');
  assert.equal(editEntry(m, 'a', { kind: 'project', project: 'globex' }, now), 'ok');
  assert.equal(m.entries[0].project, 'globex');
  assert.equal(editEntry(m, 'a', { kind: 'delete' }, now), 'ok');
  assert.equal(m.entries.length, 0);
  assert.equal(editEntry(m, 'a', { kind: 'note', note: 'x' }, now), 'missing');
});

test('editEntry: rejects invalid results against the current data', () => {
  const now = T0 + 5 * HOUR;
  const m = data(
    { id: 'a', project: 'wp', start: iso(T0), end: iso(T0 + HOUR) },
    { id: 'r', project: 'wp', start: iso(T0 + 2 * HOUR) },
  );
  assert.equal(editEntry(m, 'a', { kind: 'start', ms: T0 + 2 * HOUR }, now), 'invalid', 'start after the end');
  assert.equal(editEntry(m, 'a', { kind: 'end', ms: now + MIN }, now), 'invalid', 'end in the future');
  assert.equal(editEntry(m, 'r', { kind: 'end', ms: now }, now), 'invalid', 'the timer has no end');
  assert.equal(editEntry(m, 'r', { kind: 'start', ms: now + MIN }, now), 'invalid', 'start in the future');
  assert.equal(editEntry(m, 'r', { kind: 'start', ms: T0 + HOUR }, now), 'ok', 'the timer start can be edited');
  assert.equal(editEntry(m, 'a', { kind: 'project', project: '  ' }, now), 'invalid');
  assert.equal(m.entries[0].start, iso(T0));
});

// --- Times -----------------------------------------------------------------------------

test('parseLocalTime: full date and HH:mm of today', () => {
  const now = local(2026, 11, 26, 18, 30);
  assert.equal(parseLocalTime('2026-11-25 09:05', now), local(2026, 11, 25, 9, 5));
  assert.equal(parseLocalTime(' 2026-11-25T9:05 ', now), local(2026, 11, 25, 9, 5));
  assert.equal(parseLocalTime('13:00', now), local(2026, 11, 26, 13));
  assert.equal(parseLocalTime('7:45', now), local(2026, 11, 26, 7, 45));
});

test('parseLocalTime: with a start, HH:mm is on that day or the next if it would be before', () => {
  const start = local(2026, 11, 25, 23);
  const now = local(2026, 11, 27, 12);
  assert.equal(parseLocalTime('23:30', now, start), local(2026, 11, 25, 23, 30));
  assert.equal(parseLocalTime('01:30', now, start), local(2026, 11, 26, 1, 30), 'crosses midnight');
  assert.equal(parseLocalTime('23:00', now, start), local(2026, 11, 26, 23), 'equal to the start → next day');
  assert.equal(parseLocalTime('2026-11-27 08:00', now, start), local(2026, 11, 27, 8), 'the full date wins');
});

test('parseLocalTime: rejects times and dates that do not exist', () => {
  for (const bad of ['', '25:00', '12:60', '2026-02-30 10:00', '2026-13-01 10:00', '10', 'noon', '10:00 am']) {
    assert.equal(parseLocalTime(bad, T0), null, bad);
  }
});

test('validateSpan: end > start, nothing in the future and a warning if over 12 h', () => {
  const now = T0 + 20 * HOUR;
  assert.deepEqual(validateSpan(T0, T0 + HOUR, now), {});
  assert.deepEqual(validateSpan(T0, T0, now), { error: 'endBeforeStart' });
  assert.deepEqual(validateSpan(T0, now + 1, now), { error: 'endFuture' });
  assert.deepEqual(validateSpan(now + 1, null, now), { error: 'startFuture' });
  assert.deepEqual(validateSpan(T0, T0 + 13 * HOUR, now), { warning: 'long' });
  assert.deepEqual(validateSpan(T0, null, now), { warning: 'long' }, 'running: counts until now');
});

test('needsStopConfirm: more than 4 h or crossed midnight', () => {
  assert.equal(needsStopConfirm(local(2026, 11, 26, 9), local(2026, 11, 26, 12)), false);
  assert.equal(needsStopConfirm(local(2026, 11, 26, 9), local(2026, 11, 26, 13, 1)), true);
  assert.equal(needsStopConfirm(local(2026, 11, 26, 23, 30), local(2026, 11, 27, 0, 15)), true);
});

test('duration and date formats', () => {
  assert.equal(formatElapsed(83 * MIN + 59_000), '1:23');
  assert.equal(formatElapsed(5 * MIN), '0:05');
  assert.equal(formatElapsed(-1), '0:00');
  assert.equal(formatHoursMinutes(5 * HOUR + 12 * MIN), '5h 12m');
  assert.equal(formatHoursMinutes(45 * MIN), '45m');
  assert.equal(formatLocalDateTime(local(2026, 1, 5, 7, 3)), '2026-01-05 07:03');
  const text = formatLocalDateTime(T0);
  assert.equal(parseLocalTime(text, 0), T0, 'the displayed format can be entered again');
});

test('orderProjectChoices: first the current window, then the running ones, the rest in their order', () => {
  const names = ['a', 'b', 'C', 'd'];
  const running = (n: string) => n === 'd' || n === 'b';
  assert.deepEqual(orderProjectChoices(names, (n) => n, 'c', running), ['C', 'b', 'd', 'a']);
  assert.deepEqual(orderProjectChoices(names, (n) => n, null, running), ['b', 'd', 'a', 'C']);
  assert.deepEqual(orderProjectChoices(names, (n) => n, 'zz', () => false), names);
});
