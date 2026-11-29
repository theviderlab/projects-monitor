import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { hookGroups, hooksInstalled, hooksStatus, installHooks, isOwnHook, NOTIFICATION_MATCHER, uninstallHooks } from '../../src/core/hooks';
import { install, installedStatus, isInstalled, refreshReporterIfInstalled, uninstall } from '../../src/core/installer';

const REPORTER = 'C:\\Users\\u\\.claude\\projects-monitor\\reporter.ps1';
const FOREIGN = { type: 'command', command: 'node', args: ['C:\\tools\\other-hook.js'] };

function foreignSettings(): Record<string, unknown> {
  return {
    model: 'opus',
    env: { A: '1' },
    hooks: {
      Stop: [{ hooks: [FOREIGN] }],
      PreToolUse: [{ matcher: 'Bash', hooks: [FOREIGN] }],
      CwdChanged: [{ hooks: [FOREIGN] }],
    },
  };
}

test('hookGroups follows the contract in architecture.md 6', () => {
  const g = hookGroups(REPORTER);
  assert.deepEqual(Object.keys(g), [
    'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'Notification',
    'PostToolBatch', 'Stop', 'StopFailure', 'PreCompact', 'PostCompact', 'SessionEnd',
  ]);
  const h = g.Stop[0].hooks![0] as Record<string, unknown>;
  assert.deepEqual(h, {
    type: 'command', command: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', REPORTER], async: true,
  });
  assert.equal('timeout' in h, false, 'timeout no aplica a async');
  const end = g.SessionEnd[0].hooks![0] as Record<string, unknown>;
  assert.equal(end.async, false);
  assert.equal(end.timeout, 5);
});

test('isOwnHook: exact path (case-insensitive) or any ...\\projects-monitor\\reporter.ps1', () => {
  const own = (p: string) => ({ type: 'command', command: 'powershell.exe', args: ['-File', p] });
  assert.ok(isOwnHook(own(REPORTER.toUpperCase()), REPORTER));
  assert.ok(isOwnHook(own('D:\\old\\projects-monitor\\reporter.ps1'), REPORTER));
  assert.ok(!isOwnHook(FOREIGN, REPORTER));
  assert.ok(!isOwnHook(own('C:\\x\\reporter.ps1'), REPORTER));
  assert.ok(!isOwnHook('texto', REPORTER));
});

test('installHooks: adds without touching other hooks and is idempotent', () => {
  const before = foreignSettings();
  const r1 = installHooks(before, REPORTER);
  assert.equal(r1.changed, true);
  const hooks = r1.settings.hooks as Record<string, unknown[]>;
  assert.deepEqual(hooks.Stop[0], { hooks: [FOREIGN] }, 'the foreign hook stays first and unchanged');
  assert.equal(hooks.Stop.length, 2);
  assert.deepEqual(hooks.CwdChanged, [{ hooks: [FOREIGN] }]);
  assert.equal(r1.settings.model, 'opus');
  assert.deepEqual(before, foreignSettings(), 'does not mutate the input');
  assert.ok(hooksInstalled(r1.settings, REPORTER));

  const r2 = installHooks(r1.settings, REPORTER);
  assert.equal(r2.changed, false);
  assert.deepEqual(r2.settings, r1.settings);
});

test('installHooks: replaces an install with another path', () => {
  const old = installHooks({}, 'D:\\old\\projects-monitor\\reporter.ps1').settings;
  const r = installHooks(old, REPORTER);
  const all = JSON.stringify(r.settings);
  assert.ok(!all.includes('D:\\\\old'));
  assert.equal((r.settings.hooks as Record<string, unknown[]>).Stop.length, 1);
});

test('uninstallHooks: removes only our own, even inside a mixed group', () => {
  const s = installHooks(foreignSettings(), REPORTER).settings;
  const hooks = s.hooks as Record<string, { hooks: unknown[] }[]>;
  hooks.Notification[0].hooks.push(FOREIGN); // mixed group
  const r = uninstallHooks(s, REPORTER);
  assert.equal(r.changed, true);
  assert.deepEqual(r.settings, {
    ...foreignSettings(),
    hooks: {
      ...(foreignSettings().hooks as object),
      Notification: [{ matcher: NOTIFICATION_MATCHER, hooks: [FOREIGN] }],
    },
  });
  assert.equal(uninstallHooks(r.settings, REPORTER).changed, false);
  // Without foreign hooks, the `hooks` key disappears.
  assert.deepEqual(uninstallHooks(installHooks({ a: 1 }, REPORTER).settings, REPORTER).settings, { a: 1 });
});

test('hooksStatus: none, current and outdated (older version, another path, mixed group)', () => {
  assert.equal(hooksStatus({}, REPORTER), 'none');
  assert.equal(hooksStatus(foreignSettings(), REPORTER), 'none');
  const current = installHooks(foreignSettings(), REPORTER).settings;
  assert.equal(hooksStatus(current, REPORTER), 'current');

  const old = JSON.parse(JSON.stringify(current));
  delete old.hooks.PreCompact; // install from an older version
  assert.equal(hooksStatus(old, REPORTER), 'outdated');
  assert.equal(hooksStatus(installHooks(old, REPORTER).settings, REPORTER), 'current');

  assert.equal(hooksStatus(installHooks({}, 'D:\\old\\projects-monitor\\reporter.ps1').settings, REPORTER), 'outdated');

  const mixed = JSON.parse(JSON.stringify(current));
  mixed.hooks.Stop[1].hooks.push(FOREIGN);
  assert.equal(hooksStatus(mixed, REPORTER), 'outdated');
});

test('installHooks: "hooks" with an invalid shape aborts', () => {
  assert.throws(() => installHooks({ hooks: [] }, REPORTER), /not an object/);
});

/** `home` stands for a user profile; the default has a space and non-ASCII characters (D61). */
function sandbox(home = 'José Pérez') {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-inst-')), home);
  const bundled = path.join(root, 'ext', 'reporter.ps1');
  fs.mkdirSync(path.dirname(bundled), { recursive: true });
  fs.writeFileSync(bundled, '# reporter v1');
  return {
    root,
    p: {
      settings: path.join(root, 'claude', 'settings.json'),
      bundledReporter: bundled,
      reporter: path.join(root, 'home', 'projects-monitor', 'reporter.ps1'),
    },
  };
}

test('install/uninstall end to end: backup, copy, idempotence', async () => {
  const { root, p } = sandbox();
  const now = new Date(2026, 10, 23, 15, 4, 5);
  try {
    // Without settings.json: created, no backup.
    let r = await install(p, now);
    assert.deepEqual(r, { changed: true, backup: null, reporterCopied: true });
    assert.equal(fs.readFileSync(p.reporter, 'utf8'), '# reporter v1');
    assert.ok(await isInstalled(p));
    assert.equal(await installedStatus(p), 'current');

    // Second time: nothing to do, no backup.
    r = await install(p, now);
    assert.deepEqual(r, { changed: false, backup: null, reporterCopied: false });

    // With foreign hooks: timestamped backup and the foreign hook is kept.
    fs.writeFileSync(p.settings, JSON.stringify(foreignSettings()));
    r = await install(p, now);
    assert.equal(r.backup, `${p.settings}.bak-20261123-150405`);
    assert.deepEqual(JSON.parse(fs.readFileSync(r.backup!, 'utf8')), foreignSettings());
    const saved = JSON.parse(fs.readFileSync(p.settings, 'utf8'));
    assert.equal(saved.hooks.Stop.length, 2);
    assert.ok(!fs.readdirSync(path.dirname(p.settings)).some((f) => f.endsWith('.tmp')));

    r = await uninstall(p, new Date(2026, 10, 23, 15, 4, 6));
    assert.equal(r.changed, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(p.settings, 'utf8')), foreignSettings());
    assert.ok(fs.existsSync(p.reporter), 'the reporter is left');
    assert.equal(await isInstalled(p), false);
    assert.equal(await installedStatus(p), 'none');
  } finally {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  }
});

test('install: an invalid settings.json touches nothing', async () => {
  const { root, p } = sandbox();
  try {
    fs.mkdirSync(path.dirname(p.settings), { recursive: true });
    fs.writeFileSync(p.settings, '{ "hooks": { // comment\n');
    await assert.rejects(install(p), /not valid JSON/);
    assert.equal(fs.readFileSync(p.settings, 'utf8'), '{ "hooks": { // comment\n');
    assert.ok(!fs.existsSync(p.reporter));
    assert.deepEqual(fs.readdirSync(path.dirname(p.settings)), ['settings.json']);
  } finally {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  }
});

test('install: a profile path with spaces and non-ASCII characters round-trips in settings.json (D61)', async () => {
  const { root, p } = sandbox('Zoë O’Brien — 山田');
  try {
    await install(p);
    const bytes = fs.readFileSync(p.settings);
    assert.notEqual(bytes[0], 0xef, 'UTF-8 without BOM');
    const saved = JSON.parse(bytes.toString('utf8'));
    const args = saved.hooks.Stop[0].hooks[0].args as string[];
    assert.equal(args[args.length - 1], p.reporter, 'exact path, no quoting or escaping');
    assert.ok(fs.existsSync(args[args.length - 1]));
    assert.equal(await installedStatus(p), 'current');
  } finally {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  }
});

test('install: settings.json empty, whitespace or with a BOM is accepted and keeps its keys', async () => {
  for (const text of ['', '  \r\n', '﻿{ "model": "opus" }']) {
    const { root, p } = sandbox();
    try {
      fs.mkdirSync(path.dirname(p.settings), { recursive: true });
      fs.writeFileSync(p.settings, text, 'utf8');
      const r = await install(p);
      assert.equal(r.changed, true, JSON.stringify(text));
      assert.ok(r.backup, 'an existing file is backed up even if empty');
      const saved = JSON.parse(fs.readFileSync(p.settings, 'utf8'));
      if (text.includes('model')) assert.equal(saved.model, 'opus');
      assert.equal(await installedStatus(p), 'current');
    } finally {
      fs.rmSync(path.dirname(root), { recursive: true, force: true });
    }
  }
});

test('install: settings.json that is not an object, or with invalid "hooks", touches nothing', async () => {
  for (const text of ['[]', 'null', '"x"', '{ "hooks": [] }', '{ "hooks": "none" }']) {
    const { root, p } = sandbox();
    try {
      fs.mkdirSync(path.dirname(p.settings), { recursive: true });
      fs.writeFileSync(p.settings, text);
      await assert.rejects(install(p), /not a JSON object|not an object/, text);
      assert.equal(fs.readFileSync(p.settings, 'utf8'), text);
      assert.ok(!fs.existsSync(p.reporter), `${text}: reporter not copied`);
      assert.deepEqual(fs.readdirSync(path.dirname(p.settings)), ['settings.json'], `${text}: no backup or tmp`);
    } finally {
      fs.rmSync(path.dirname(root), { recursive: true, force: true });
    }
  }
});

test('install: without the .claude folder (Claude Code never ran) it is created', async () => {
  const { root, p } = sandbox();
  try {
    assert.ok(!fs.existsSync(path.dirname(p.settings)));
    const r = await install(p);
    assert.deepEqual(r, { changed: true, backup: null, reporterCopied: true });
    assert.ok(await isInstalled(p));
  } finally {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  }
});

test('copyReporter: the Zone.Identifier stream of a downloaded .vsix is not carried over (D61)', async (t) => {
  if (process.platform !== 'win32') return t.skip('NTFS only');
  const { root, p } = sandbox();
  try {
    try {
      fs.writeFileSync(`${p.bundledReporter}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
    } catch {
      return t.skip('alternate data streams not supported here');
    }
    await install(p);
    assert.equal(fs.readFileSync(p.reporter, 'utf8'), '# reporter v1');
    assert.throws(() => fs.readFileSync(`${p.reporter}:Zone.Identifier`), { code: 'ENOENT' });
  } finally {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  }
});

test('refreshReporterIfInstalled (D25): only if there is already a copy, and only if it differs', async () => {
  const { root, p } = sandbox();
  try {
    assert.equal(await refreshReporterIfInstalled(p), false);
    assert.ok(!fs.existsSync(p.reporter));
    await install(p);
    assert.equal(await refreshReporterIfInstalled(p), false);
    fs.writeFileSync(p.bundledReporter, '# reporter v2');
    assert.equal(await refreshReporterIfInstalled(p), true);
    assert.equal(fs.readFileSync(p.reporter, 'utf8'), '# reporter v2');
  } finally {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  }
});
