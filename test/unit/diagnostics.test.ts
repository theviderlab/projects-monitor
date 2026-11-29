import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  diagnose,
  findClaudeCode,
  Finding,
  formatReport,
  groupPolicy,
  lastSessionEventMs,
  maskHome,
  parsePowerShellInfo,
  PowerShellInfo,
  problemCount,
  queryPowerShell,
  SetupFacts,
  windowsPowerShellEnv,
} from '../../src/core/diagnostics';
import { reporterInfo, settingsInfo } from '../../src/core/installer';
import { installHooks } from '../../src/core/hooks';

const HOME = 'C:\\Users\\José Pérez';
const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);

const PS_OK: PowerShellInfo = {
  policies: { MachinePolicy: 'Undefined', UserPolicy: 'Undefined', Process: 'Bypass', CurrentUser: 'Undefined', LocalMachine: 'Restricted' },
  languageMode: 'FullLanguage',
  version: '5.1.26100.1',
};

function facts(over: Partial<SetupFacts> = {}): SetupFacts {
  return {
    extensionVersion: '0.1.0',
    vscodeVersion: '1.147.0',
    osRelease: '10.0.26300',
    arch: 'x64',
    home: HOME,
    dataDir: `${HOME}\\.claude\\projects-monitor`,
    claude: { marker: `${HOME}\\.claude.json`, extensionVersion: '2.1.329' },
    settingsPath: `${HOME}\\.claude\\settings.json`,
    settings: { exists: true, error: null, status: 'current', disableAllHooks: false },
    reporterPath: `${HOME}\\.claude\\projects-monitor\\reporter.ps1`,
    reporter: { exists: true, matchesBundled: true },
    powershell: PS_OK,
    selfTest: { ok: true, ms: 640 },
    selfTestTimeoutSeconds: 30,
    lastEventMs: NOW - 5 * 60_000,
    nowMs: NOW,
    ...over,
  };
}

const levels = (fs: Finding[]) => fs.map((f) => f.level).join(',');
const errors = (fs: Finding[]) => fs.filter((f) => f.level === 'error' || f.level === 'warning').map((f) => f.text);

test('diagnose: everything right → no problems, LocalMachine Restricted does not matter', () => {
  const out = diagnose(facts());
  assert.equal(problemCount(out), 0, JSON.stringify(out));
  assert.equal(levels(out), 'ok,ok,ok,ok,ok,info');
  assert.match(out[0].text, /extension 2\.1\.329/);
  assert.match(out[5].text, /5m ago/);
});

test('diagnose: Claude Code not found is a warning; a marker file without the extension is enough (CLI)', () => {
  const missing = diagnose(facts({ claude: { marker: null, extensionVersion: null } }));
  assert.equal(missing[0].level, 'warning');
  assert.match(missing[0].text, /not found/);
  const cli = diagnose(facts({ claude: { marker: `${HOME}\\.claude.json`, extensionVersion: null } }));
  assert.equal(cli[0].level, 'ok');
  assert.match(formatReport(facts({ claude: { marker: `${HOME}\\.claude.json`, extensionVersion: null } }), cli), /Claude Code found \(~\\\.claude\.json\)/);
});

test('findClaudeCode: ~/.claude with only our data folder does not count (clean-test finding)', async () => {
  const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-diag-')), 'José Pérez');
  const claudeDir = path.join(home, '.claude');
  try {
    fs.mkdirSync(path.join(claudeDir, 'projects-monitor', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), '{}'); // our installer may create it too
    assert.equal(await findClaudeCode(home, claudeDir), null);

    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(home, '.local', 'bin', 'claude.exe'), '');
    assert.equal(await findClaudeCode(home, claudeDir), path.join(home, '.local', 'bin', 'claude.exe'));
    fs.mkdirSync(path.join(claudeDir, 'projects'));
    assert.equal(await findClaudeCode(home, claudeDir), path.join(claudeDir, 'projects'));
    fs.writeFileSync(path.join(home, '.claude.json'), '{}');
    assert.equal(await findClaudeCode(home, claudeDir), path.join(home, '.claude.json'));

    const custom = path.join(home, 'custom-config'); // CLAUDE_CONFIG_DIR
    fs.mkdirSync(custom);
    fs.writeFileSync(path.join(custom, '.claude.json'), '{}');
    fs.rmSync(path.join(home, '.claude.json'));
    assert.equal(await findClaudeCode(home, custom), path.join(custom, '.claude.json'));
  } finally {
    fs.rmSync(path.dirname(home), { recursive: true, force: true });
  }
});

test('diagnose: settings.json unreadable, disableAllHooks, hooks missing or outdated', () => {
  const broken = diagnose(facts({ settings: { exists: true, error: 'settings.json is not valid JSON (x)', status: 'none', disableAllHooks: false } }));
  assert.equal(errors(broken).length, 1);
  assert.match(errors(broken)[0], /Couldn't read .*not valid JSON/);

  const disabled = diagnose(facts({ settings: { exists: true, error: null, status: 'current', disableAllHooks: true } }));
  assert.match(errors(disabled)[0], /disableAllHooks/);

  const none = diagnose(facts({ settings: { exists: false, error: null, status: 'none', disableAllHooks: false }, reporter: { exists: false, matchesBundled: false }, selfTest: null }));
  assert.deepEqual(errors(none), ['Hooks not installed: run Install Hooks.'], 'a missing reporter is not reported twice');
  assert.ok(none.some((f) => f.level === 'info' && /skipped/.test(f.text)));

  const old = diagnose(facts({ settings: { exists: true, error: null, status: 'outdated', disableAllHooks: false } }));
  assert.equal(old.find((f) => /older version/.test(f.text))?.level, 'warning');
});

test('diagnose: hooks installed but the reporter is missing or differs', () => {
  const missing = diagnose(facts({ reporter: { exists: false, matchesBundled: false }, selfTest: null }));
  assert.match(errors(missing)[0], /file is missing/);
  const differs = diagnose(facts({ reporter: { exists: true, matchesBundled: false } }));
  assert.equal(differs.find((f) => /isn't the one/.test(f.text))?.level, 'warning');
});

test('diagnose: Group Policy and language mode', () => {
  const ps = (policies: Record<string, string>, languageMode = 'FullLanguage') =>
    diagnose(facts({ powershell: { ...PS_OK, policies: { ...PS_OK.policies, ...policies }, languageMode } }));
  assert.match(errors(ps({ MachinePolicy: 'AllSigned' }))[0], /AllSigned is set by Group Policy \(MachinePolicy\)/);
  assert.match(errors(ps({ UserPolicy: 'Restricted' }))[0], /UserPolicy/);
  assert.equal(problemCount(ps({ MachinePolicy: 'RemoteSigned' })), 0, 'RemoteSigned lets an unmarked local script run');
  assert.match(ps({ MachinePolicy: 'RemoteSigned' })[3].text, /Group Policy: MachinePolicy RemoteSigned/);
  assert.equal(problemCount(ps({ MachinePolicy: 'Unrestricted', UserPolicy: 'AllSigned' })), 0, 'MachinePolicy wins');
  assert.match(errors(ps({}, 'ConstrainedLanguage'))[0], /ConstrainedLanguage/);
  assert.match(errors(diagnose(facts({ powershell: null })))[0], /powershell\.exe/);
});

test('diagnose: self-test failure and no events', () => {
  const out = diagnose(facts({ selfTest: { ok: false, reason: 'timeout', detail: '' }, lastEventMs: null }));
  assert.deepEqual(errors(out), ["Reporter test failed: the reporter didn't finish within 30 s."]);
  assert.match(out[out.length - 1].text, /No session events yet/);
  const now = diagnose(facts({ lastEventMs: NOW - 10_000 }));
  assert.match(now[now.length - 1].text, /less than a minute/);
});

test('groupPolicy: first scope other than Undefined', () => {
  assert.equal(groupPolicy(PS_OK), null);
  assert.deepEqual(groupPolicy({ ...PS_OK, policies: { UserPolicy: 'AllSigned' } }), { scope: 'UserPolicy', policy: 'AllSigned' });
});

test('parsePowerShellInfo', () => {
  const out = 'policy MachinePolicy Undefined\r\npolicy UserPolicy Undefined\r\npolicy Process Bypass\r\npolicy CurrentUser RemoteSigned\r\n' +
    'policy LocalMachine Restricted\r\nlanguage FullLanguage\r\nversion 5.1.26100.7019\r\n';
  assert.deepEqual(parsePowerShellInfo(out), {
    policies: { MachinePolicy: 'Undefined', UserPolicy: 'Undefined', Process: 'Bypass', CurrentUser: 'RemoteSigned', LocalMachine: 'Restricted' },
    languageMode: 'FullLanguage',
    version: '5.1.26100.7019',
  });
  assert.equal(parsePowerShellInfo(''), null);
  assert.equal(parsePowerShellInfo('garbage\r\n'), null);
});

test('maskHome: only whole path components, case-insensitive', () => {
  assert.equal(maskHome('C:\\USERS\\josé pérez\\.claude\\settings.json', HOME), '~\\.claude\\settings.json');
  assert.equal(maskHome(`(${HOME})`, HOME + '\\'), '(~)');
  assert.equal(maskHome('C:\\Users\\José Pérez2\\x', HOME), 'C:\\Users\\José Pérez2\\x');
  assert.equal(maskHome('x', ''), 'x');
});

test('formatReport: header, marks, summary and no user profile', () => {
  const f = facts({ settings: { exists: true, error: null, status: 'outdated', disableAllHooks: false } });
  const text = formatReport(f, diagnose(f));
  assert.ok(!text.includes('José'), text);
  const lines = text.split('\n');
  assert.match(lines[0], /^Projects Monitor — Check Setup \(\d{4}-\d\d-\d\d \d\d:\d\d\)$/);
  assert.equal(lines[1], 'Projects Monitor 0.1.0 · VS Code 1.147.0 · Windows 10.0.26300 (x64)');
  assert.equal(lines[2], 'Claude Code settings: ~\\.claude\\settings.json');
  assert.ok(lines.includes('⚠ Hooks are from an older version: run Install or Update Hooks.'));
  assert.equal(lines[lines.length - 2], '1 problem found.');
  assert.match(formatReport(facts(), diagnose(facts())), /Everything looks right\.\n$/);
});

test('settingsInfo and reporterInfo read the real files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-diag-'));
  const p = {
    settings: path.join(root, 'settings.json'),
    bundledReporter: path.join(root, 'bundled.ps1'),
    reporter: path.join(root, 'projects-monitor', 'reporter.ps1'),
  };
  try {
    assert.deepEqual(await settingsInfo(p), { exists: false, error: null, status: 'none', disableAllHooks: false });
    fs.writeFileSync(p.settings, '{ broken');
    const broken = await settingsInfo(p);
    assert.equal(broken.exists, true);
    assert.match(broken.error!, /not valid JSON/);
    fs.writeFileSync(p.settings, JSON.stringify({ ...installHooks({}, p.reporter).settings, disableAllHooks: true }));
    assert.deepEqual(await settingsInfo(p), { exists: true, error: null, status: 'current', disableAllHooks: true });

    fs.writeFileSync(p.bundledReporter, '# v2');
    assert.deepEqual(await reporterInfo(p), { exists: false, matchesBundled: false });
    fs.mkdirSync(path.dirname(p.reporter));
    fs.writeFileSync(p.reporter, '# v1');
    assert.deepEqual(await reporterInfo(p), { exists: true, matchesBundled: false });
    fs.writeFileSync(p.reporter, '# v2');
    assert.deepEqual(await reporterInfo(p), { exists: true, matchesBundled: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('lastSessionEventMs: newest .json, null without folder or files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-diag-'));
  try {
    assert.equal(await lastSessionEventMs(path.join(root, 'missing')), null);
    assert.equal(await lastSessionEventMs(root), null);
    fs.writeFileSync(path.join(root, 'a.json'), '{}');
    fs.writeFileSync(path.join(root, 'b.json'), '{}');
    fs.writeFileSync(path.join(root, 'c.lock'), '');
    fs.utimesSync(path.join(root, 'a.json'), new Date(NOW), new Date(NOW));
    fs.utimesSync(path.join(root, 'b.json'), new Date(NOW - 60_000), new Date(NOW - 60_000));
    fs.utimesSync(path.join(root, 'c.lock'), new Date(NOW + 60_000), new Date(NOW + 60_000));
    assert.equal(await lastSessionEventMs(root), NOW);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('queryPowerShell: real powershell.exe returns the policies and FullLanguage', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  const info = await queryPowerShell();
  assert.ok(info, 'powershell.exe ran');
  assert.equal(info!.policies.Process, 'Bypass');
  assert.ok('MachinePolicy' in info!.policies);
  assert.equal(info!.languageMode, 'FullLanguage');
  assert.match(info!.version ?? '', /^5\.1\./);
});

test('windowsPowerShellEnv: drops PSModulePath in any case and keeps the rest', () => {
  const env = { PSModulePath: 'C:\\pwsh7', psmodulepath: 'x', Path: 'C:\\Windows', USERPROFILE: 'C:\\Users\\a' };
  assert.deepEqual(windowsPowerShellEnv(env), { Path: 'C:\\Windows', USERPROFILE: 'C:\\Users\\a' });
});

test('queryPowerShell: a PowerShell 7 PSModulePath does not hide the policies', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  // A PowerShell 7-only copy of Microsoft.PowerShell.Security first in the path, as `pwsh` leaves it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-ps7-'));
  const mod = path.join(dir, 'Microsoft.PowerShell.Security');
  fs.mkdirSync(mod);
  fs.writeFileSync(
    path.join(mod, 'Microsoft.PowerShell.Security.psd1'),
    "@{ ModuleVersion = '7.0.0.0'; PowerShellVersion = '7.0'; CompatiblePSEditions = @('Core'); CmdletsToExport = 'Get-ExecutionPolicy' }",
  );
  const saved = process.env.PSModulePath;
  process.env.PSModulePath = `${dir};${saved ?? ''}`;
  try {
    const info = await queryPowerShell();
    assert.equal(info?.policies.Process, 'Bypass');
  } finally {
    if (saved === undefined) delete process.env.PSModulePath;
    else process.env.PSModulePath = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
