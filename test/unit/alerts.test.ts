import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  chooseChannel, escapeXml, FOCUS_GRACE_MS, focusUri, isPriority, isValidSessionId, noWindowFocused,
  resolveSound, sessionFromFocusUri, toastXml, togglePriority,
} from '../../src/core/alerts';
import { expandFolderSetting } from '../../src/core/catalog';
import { parseRegistryEntry, RegistryEntry } from '../../src/core/navigation';
import { claimNotification, releaseNotification } from '../../src/core/notify';

const NOW = Date.parse('2026-11-24T12:00:00Z');
const alive = () => true;
const own = (focused = false, changedAtMs = NOW - 10_000) => ({ windowId: 'me', focused, changedAtMs });
const entry = (windowId: string, extra: Partial<RegistryEntry> = {}): RegistryEntry => ({
  windowId, pid: 100, workspaceFile: null, folders: [], ...extra,
});

test('noWindowFocused: this window focused → no', () => {
  assert.deepEqual(noWindowFocused([], own(true), NOW, alive), { none: false, waitMs: 0 });
});

test('noWindowFocused: another live window focused → no', () => {
  const r = noWindowFocused([entry('a', { focused: true, focusChangedAtMs: NOW - 60_000 })], own(), NOW, alive);
  assert.deepEqual(r, { none: false, waitMs: 0 });
});

test('noWindowFocused: all unfocused past the grace period → yes', () => {
  const r = noWindowFocused([entry('a', { focused: false, focusChangedAtMs: NOW - 5_000 })], own(), NOW, alive);
  assert.deepEqual(r, { none: true, waitMs: 0 });
});

test('noWindowFocused: within the grace period returns how long is left (quick window switch)', () => {
  const r = noWindowFocused([entry('a', { focused: false, focusChangedAtMs: NOW - 1_000 })], own(), NOW, alive);
  assert.deepEqual(r, { none: false, waitMs: FOCUS_GRACE_MS - 1_000 });
  const mine = noWindowFocused([], own(false, NOW - 500), NOW, alive);
  assert.deepEqual(mine, { none: false, waitMs: FOCUS_GRACE_MS - 500 });
});

test('noWindowFocused: ignores dead windows and its own entry (uses the real state)', () => {
  const entries = [
    entry('dead', { pid: 7, focused: true, focusChangedAtMs: NOW - 60_000 }),
    entry('me', { focused: true, focusChangedAtMs: NOW }),
  ];
  const r = noWindowFocused(entries, own(), NOW, (pid) => pid !== 7);
  assert.deepEqual(r, { none: true, waitMs: 0 });
});

test('noWindowFocused: an entry from an older version (no focus) counts as unfocused', () => {
  assert.deepEqual(noWindowFocused([entry('old')], own(), NOW, alive), { none: true, waitMs: 0 });
});

test('chooseChannel follows the table in architecture.md 7.10', () => {
  assert.equal(chooseChannel(true, false, true), 'notification');
  assert.equal(chooseChannel(true, false, false), 'notification');
  assert.equal(chooseChannel(false, true, true), 'toast');
  assert.equal(chooseChannel(false, true, false), 'wait');
  assert.equal(chooseChannel(false, false, true), 'wait');
});

test('isPriority / togglePriority: by name, ignoring case and whitespace', () => {
  assert.ok(isPriority('Globex', ['globex ']));
  assert.ok(!isPriority('globex-web', ['globex']));
  assert.ok(!isPriority('', ['']));
  assert.deepEqual(togglePriority(['a', 'Globex'], 'GLOBEX'), ['a']);
  assert.deepEqual(togglePriority(['a'], ' globex '), ['a', 'globex']);
});

test('focusUri and sessionFromFocusUri round trip, with id validation', () => {
  const u = new URL(focusUri('vscode', 'theviderlab.projects-monitor', '00893aaf-19fa'));
  assert.equal(u.href, 'vscode://theviderlab.projects-monitor/focus?session=00893aaf-19fa');
  assert.equal(sessionFromFocusUri(u.pathname, u.search.slice(1)), '00893aaf-19fa');
  assert.equal(sessionFromFocusUri('/focus/', 'session=abc'), 'abc');
  assert.equal(sessionFromFocusUri('/other', 'session=abc'), null);
  assert.equal(sessionFromFocusUri('/focus', 'session=..%5C..%5Cx'), null);
  assert.equal(sessionFromFocusUri('/focus', ''), null);
  assert.ok(isValidSessionId('a_b-C9'));
  assert.ok(!isValidSessionId('a/b'));
});

test('escapeXml escapes the five characters and strips invalid control characters', () => {
  assert.equal(escapeXml(`<a href="x">&'\u0001`), '&lt;a href=&quot;x&quot;&gt;&amp;&apos;');
});

test('toastXml: silent, protocol, escaped and truncated text', () => {
  const xml = toastXml('ñandú <b>', `rm -rf "x" && echo 'y' 🚀 ${'z'.repeat(400)}`, 'vscode://e/focus?session=a&b=1');
  assert.match(xml, /^<toast activationType="protocol" launch="vscode:\/\/e\/focus\?session=a&amp;b=1">/);
  assert.match(xml, /<audio silent="true"\/><\/toast>$/);
  assert.match(xml, /<text>ñandú &lt;b&gt;<\/text>/);
  assert.match(xml, /&quot;x&quot; &amp;&amp; echo &apos;y&apos; 🚀/);
  const body = /<text>(rm[^<]*)<\/text>/.exec(xml)![1];
  assert.ok(body.endsWith('…') && body.length < 300);
  assert.ok(!toastXml('t', '  ', 'u').includes('<text>  </text>'));
});

test('resolveSound: only existing .wav files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-alerts-'));
  try {
    const wav = path.join(dir, 'a b.wav');
    fs.writeFileSync(wav, '');
    assert.equal(resolveSound(wav), wav);
    assert.equal(resolveSound(path.join(dir, 'missing.wav')), null);
    assert.equal(resolveSound(path.join(dir, 'a.mp3'), () => true), null);
    assert.equal(resolveSound(null), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the prioritySound default in package.json points to a .wav in %WINDIR%\\Media', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
  const def: string = pkg.contributes.configuration.properties['projectsMonitor.prioritySound'].default;
  const expanded = expandFolderSetting(def, { WINDIR: 'C:\\Windows' }, 'C:\\Users\\x');
  assert.equal(expanded, 'C:\\Windows\\Media\\Windows Notify System Generic.wav');
  if (process.env.WINDIR) assert.ok(resolveSound(expandFolderSetting(def, process.env, os.homedir())));
});

test('parseRegistryEntry reads the published focus (and omits it if missing)', () => {
  const e = parseRegistryEntry('w', JSON.stringify({ pid: 1, focused: false, focusChangedAt: '2026-11-24T11:59:00.000Z' }));
  assert.equal(e?.focused, false);
  assert.equal(e?.focusChangedAtMs, Date.parse('2026-11-24T11:59:00.000Z'));
  const old = parseRegistryEntry('w', JSON.stringify({ pid: 1, focused: 'yes', focusChangedAt: 'nope' }));
  assert.ok(old && !('focused' in old) && !('focusChangedAtMs' in old) && !('focusLostAtMs' in old));
  const lost = parseRegistryEntry('w', JSON.stringify({ pid: 1, focusLostAt: '2026-11-24T11:58:00.000Z' }));
  assert.equal(lost?.focusLostAtMs, Date.parse('2026-11-24T11:58:00.000Z'));
});

test('releaseNotification gives the alert back: another window can claim it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-alerts-'));
  try {
    assert.ok(await claimNotification(dir, 's', 'k'));
    assert.ok(!(await claimNotification(dir, 's', 'k')));
    await releaseNotification(dir, 's', 'k');
    assert.ok(await claimNotification(dir, 's', 'k'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
