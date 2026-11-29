#!/usr/bin/env node
// Clean-install test (Phase 6, step 4): an isolated VS Code instance with a fake user profile
// whose path has a space and non-ASCII characters, so nothing of the real environment leaks in.
//
//   node scripts/clean-test.js            create the profile, install the .vsix and open VS Code
//   node scripts/clean-test.js --remove   close that instance's processes and delete everything
//
// The instance gets its own --user-data-dir and --extensions-dir, and USERPROFILE, HOMEDRIVE,
// HOMEPATH, APPDATA and LOCALAPPDATA point inside the fake profile. Claude Code, the extension,
// the reporter and the hooks inherit that environment, so `~/.claude` is the fake one and the
// real `~/.claude/settings.json` is never touched (checked by hash on --remove).
//
// Development tool: not packaged (.vscodeignore).

'use strict';

const { spawn, spawnSync, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = path.join(os.tmpdir(), 'projects-monitor-clean-test');
const HOME = path.join(BASE, 'José Pérez');
const USER_DATA = path.join(BASE, 'vscode-data');
const EXTENSIONS = path.join(BASE, 'vscode-extensions');
const STAMP = path.join(BASE, 'real-settings.sha256');
const REAL_SETTINGS = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');

function hashOf(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return 'missing';
  }
}

/** Environment of the isolated instance: fake profile, nothing from Claude Code, VS Code or the monitor. */
function isolatedEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    // VSCODE_IPC_HOOK_CLI would send `code` to the current window instead of a new instance;
    // CLAUDE*/PROJECTS_MONITOR_* would leak this session (we may be running inside Claude Code).
    if (/^(VSCODE_|ELECTRON_|CLAUDE|PROJECTS_MONITOR_|TERM_PROGRAM)/i.test(k)) continue;
    env[k] = v;
  }
  const { root } = path.parse(HOME);
  Object.assign(env, {
    USERPROFILE: HOME,
    HOMEDRIVE: root.replace(/\\$/, ''),
    HOMEPATH: HOME.slice(root.length - 1),
    APPDATA: path.join(HOME, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'),
  });
  return env;
}

/** `code` is a .cmd: it needs a shell, so every argument is quoted for cmd. */
function codeArgs(extra) {
  return ['--user-data-dir', USER_DATA, '--extensions-dir', EXTENSIONS, ...extra].map((a) => `"${a}"`);
}

function vsixPath() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  return path.resolve(__dirname, '..', 'out', `projects-monitor-win32-${arch}.vsix`);
}

function create() {
  const vsix = vsixPath();
  if (!fs.existsSync(vsix)) {
    console.error(`No ${vsix}. Run "make package" first.`);
    process.exit(1);
  }
  const fresh = !fs.existsSync(BASE);
  for (const dir of [HOME, USER_DATA, EXTENSIONS, path.join(HOME, 'AppData', 'Roaming'), path.join(HOME, 'AppData', 'Local')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(STAMP)) fs.writeFileSync(STAMP, hashOf(REAL_SETTINGS));

  const env = isolatedEnv();
  console.log(`${fresh ? 'Created' : 'Reusing'} fake profile: ${HOME}`);
  console.log(`Installing ${path.basename(vsix)} in the isolated instance...`);
  const r = spawnSync('code', codeArgs(['--install-extension', vsix, '--force']), { env, shell: true, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error('Could not install the .vsix (is the "code" command on PATH?).');
    process.exit(1);
  }

  const child = spawn('code', codeArgs(['--new-window', HOME]), { env, shell: true, detached: true, stdio: 'ignore' });
  child.unref();
  console.log('');
  console.log('Isolated VS Code opened. In that window:');
  console.log('  - ~ is the fake profile: ~/.claude does not exist until Claude Code or the hooks create it.');
  console.log('  - Install the Claude Code extension from the Marketplace when the test needs it (it asks to log in).');
  console.log('  - Your real VS Code, extensions and ~/.claude are not touched.');
  console.log('When done: make clean-test-remove');
}

/** Processes of the isolated instance (VS Code, extension host, Claude Code, reporter): their command line or path mentions BASE. */
function testProcesses() {
  const needle = BASE.replace(/'/g, "''");
  const script =
    "$OutputEncoding = [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false); " +
    `$n = '${needle}'; ` +
    'Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -and $_.CommandLine.IndexOf($n, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or ' +
    '($_.ExecutablePath -and $_.ExecutablePath.IndexOf($n, [StringComparison]::OrdinalIgnoreCase) -ge 0) } | ' +
    "ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.Name }";
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
    return out
      .split(/\r?\n/)
      .map((l) => /^(\d+) (.+)$/.exec(l.trim()))
      .filter(Boolean)
      .map((m) => ({ pid: Number(m[1]), name: m[2] }))
      .filter((p) => p.pid !== process.pid);
  } catch {
    return [];
  }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function remove() {
  if (!fs.existsSync(BASE)) {
    console.log(`Nothing to remove (${BASE} does not exist).`);
    return;
  }
  const procs = testProcesses();
  for (const p of procs) {
    try {
      process.kill(p.pid);
      console.log(`Stopped ${p.name} (${p.pid})`);
    } catch {
      // Already gone.
    }
  }
  if (procs.length) sleep(1500);

  const before = fs.existsSync(STAMP) ? fs.readFileSync(STAMP, 'utf8').trim() : null;
  let lastErr = null;
  for (let i = 0; i < 10; i++) {
    try {
      fs.rmSync(BASE, { recursive: true, force: true });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      sleep(500);
    }
  }
  if (lastErr) {
    console.error(`Could not delete ${BASE}: ${lastErr.message}`);
    console.error('Close the isolated VS Code window and run make clean-test-remove again.');
    process.exit(1);
  }
  console.log(`Deleted ${BASE}`);

  if (before !== null) {
    const now = hashOf(REAL_SETTINGS);
    if (now === before) console.log(`Real ${REAL_SETTINGS} unchanged.`);
    else console.warn(`WARNING: the real ${REAL_SETTINGS} changed during the test (it may have been you or another session). Check it.`);
  }
}

if (process.platform !== 'win32') {
  console.error('Windows only.');
  process.exit(1);
}
if (process.argv.includes('--remove')) remove();
else create();
