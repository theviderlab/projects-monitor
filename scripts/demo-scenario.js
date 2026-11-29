#!/usr/bin/env node
// Demo scenarios for the README captures (Phase 6, step 5b): an isolated VS Code instance with a
// fake profile filled with demo data only (projects acme-store, blog, globex, initech, umbrella and a
// loose folder, scratch). Nothing of the real environment is shown or touched.
//
//   node scripts/demo-scenario.js [overview]   tree + status bar + timer; also the time report data
//   node scripts/demo-scenario.js quick-pick   adds a "Needs answer" session (Ctrl+Alt+M shows all five states)
//   node scripts/demo-scenario.js trigger [--delay N]
//                                              re-stamps the globex permission so it is alerted again:
//                                              in-app notification if a window has focus, toast if none does
//   node scripts/demo-scenario.js --remove     close the instance and delete everything
//
// Options: --size WxH resizes the window (physical pixels, e.g. 1280x800); --reinstall reinstalls the
// .vsix; --no-open only writes the data (to check it without opening VS Code). The instance lives in %PUBLIC%\projects-monitor-demo (no user name in the paths shown by
// tooltips); PROJECTS_MONITOR_DEMO_DIR changes it.
//
// Sessions have no `host.claudePid` or `windowId` (architecture.md 4.3, D52): the liveness check
// leaves them alone and none is "probably answered". Every block is pre-claimed in state\notified\
// (D23) so opening the window does not alert anything; only `trigger` produces an alert.
//
// Development tool: not packaged (.vscodeignore).

'use strict';

const { spawn, spawnSync, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BASE = process.env.PROJECTS_MONITOR_DEMO_DIR || path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'projects-monitor-demo');
const HOME = path.join(BASE, 'demo');
const USER_DATA = path.join(BASE, 'vscode-data');
const EXTENSIONS = path.join(BASE, 'vscode-extensions');
const PROJECTS = path.join(HOME, 'projects');
const WORKSPACES = path.join(HOME, 'workspaces');
const MONITOR = path.join(HOME, '.claude', 'projects-monitor');
const SESSIONS = path.join(MONITOR, 'sessions');
const STATE = path.join(MONITOR, 'state');
const TIME = path.join(MONITOR, 'time');

const CATALOG = ['acme-store', 'blog', 'globex', 'initech', 'umbrella'];
const LOOSE = 'scratch';
const PRIORITY = 'initech';
const TIMER_PROJECT = 'acme-store';
const TIMER_MINUTES = 83; // 1:23
const REPORT_PROJECT = 'acme-store';
const REPORT_DAYS = 14;
const OPEN_PROJECT = 'acme-store';
const OPEN_FILE = path.join('src', 'cart.ts');
const PERMISSION_ID = 'demo-globex-permission';

// --- helpers --------------------------------------------------------------------------------

const iso7 = (ms) => new Date(ms).toISOString().replace('Z', '0000Z'); // .NET `o` format, like the reporter
const projectDir = (name) => path.join(PROJECTS, name);
const workspaceFile = (name) => path.join(WORKSPACES, `${name}.code-workspace`);

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8'); // UTF-8 without BOM
  fs.renameSync(tmp, file);
}

const writeJson = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n');

function emptyDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

/** Deterministic PRNG per key, so every run of the same day draws the same report. */
function rng(key) {
  let h = crypto.createHash('sha256').update(key).digest().readUInt32LE(0);
  return () => {
    h = (h + 0x6d2b79f5) >>> 0;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function demoId(key) {
  const h = crypto.createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// --- environment of the isolated instance (same approach as clean-test.js) ------------------

function isolatedEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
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

function codeArgs(extra) {
  return ['--user-data-dir', USER_DATA, '--extensions-dir', EXTENSIONS, ...extra].map((a) => `"${a}"`);
}

function vsixPath() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  return path.join(ROOT, 'out', `projects-monitor-win32-${arch}.vsix`);
}

function extensionInstalled() {
  try {
    return fs.readdirSync(EXTENSIONS).some((n) => n.toLowerCase().startsWith('theviderlab.projects-monitor-'));
  } catch {
    return false;
  }
}

// --- demo projects and catalog ---------------------------------------------------------------

const DEMO_FILES = {
  'acme-store': {
    [OPEN_FILE]: `// Cart totals in integer cents: no floating-point drift at checkout.

export interface CartLine {
  sku: string;
  unitPriceCents: number;
  quantity: number;
}

export interface Totals {
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
}

const TAX_RATE = 0.0825;

export function cartTotals(lines: readonly CartLine[]): Totals {
  const subtotalCents = lines.reduce((sum, l) => sum + l.unitPriceCents * l.quantity, 0);
  const taxCents = Math.round(subtotalCents * TAX_RATE);
  return { subtotalCents, taxCents, totalCents: subtotalCents + taxCents };
}

export function formatCents(cents: number, currency = 'USD'): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
}
`,
    'src/checkout.ts': `import { cartTotals, CartLine, formatCents } from './cart';

export function checkoutSummary(lines: readonly CartLine[]): string {
  const t = cartTotals(lines);
  return \`Subtotal \${formatCents(t.subtotalCents)} · Tax \${formatCents(t.taxCents)} · Total \${formatCents(t.totalCents)}\`;
}
`,
    'test/cart.test.ts': `import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { cartTotals } from '../src/cart';

test('totals are computed in cents', () => {
  const t = cartTotals([{ sku: 'TSHIRT-M', unitPriceCents: 1999, quantity: 3 }]);
  assert.equal(t.subtotalCents, 5997);
  assert.equal(t.totalCents, 6492);
});
`,
    'package.json': '{\n  "name": "acme-store",\n  "private": true,\n  "scripts": { "test": "node --test" }\n}\n',
    'README.md': '# acme-store\n\nDemo storefront.\n',
  },
  blog: { 'posts/release-notes.md': '# Release notes\n\nWhat changed this month.\n', 'README.md': '# blog\n' },
  globex: { 'src/index.ts': 'export const answer = 42;\n', 'package.json': '{ "name": "globex", "private": true }\n' },
  initech: { 'jobs/billing.ts': 'export async function runBilling(): Promise<void> {}\n', 'README.md': '# initech\n' },
  umbrella: { 'README.md': '# umbrella\n' },
  [LOOSE]: { 'import.py': 'import csv\n\nwith open("data.csv") as f:\n    rows = list(csv.DictReader(f))\n' },
};

function writeProjects() {
  for (const [name, files] of Object.entries(DEMO_FILES)) {
    for (const [rel, text] of Object.entries(files)) {
      const file = path.join(projectDir(name), rel);
      if (!fs.existsSync(file)) writeFile(file, text);
    }
  }
  emptyDir(WORKSPACES);
  for (const name of CATALOG) {
    writeJson(workspaceFile(name), { folders: [{ path: `../projects/${name}` }], settings: {} });
  }
}

// --- VS Code settings and hooks --------------------------------------------------------------

function writeSettings() {
  const file = path.join(USER_DATA, 'User', 'settings.json');
  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // First run (or a file VS Code saved with comments): start over.
  }
  writeJson(file, {
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'chat.commandCenter.enabled': false,
    'security.workspace.trust.enabled': false,
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'extensions.ignoreRecommendations': true,
    'git.openRepositoryInParentFolders': 'never',
    'editor.minimap.enabled': false,
    ...current,
    // Always ours: the scenario depends on them.
    'projectsMonitor.workspacesFolder': WORKSPACES,
    'projectsMonitor.priorityProjects': [PRIORITY],
    'projectsMonitor.staleMinutes': 1440, // the captures can take a while: nothing goes stale
    'projectsMonitor.toast': true,
    'projectsMonitor.prioritySound': '',
    'projectsMonitor.focusTracking': false, // the report shows only the demo data
  });
}

/** Installs the hooks in the fake ~/.claude, so no "Install Hooks" offer covers the captures (D63). */
function installHooks() {
  const installerJs = path.join(ROOT, 'out', 'src', 'core', 'installer.js');
  if (!fs.existsSync(installerJs)) throw new Error(`No ${installerJs}. Run "make build" first.`);
  const { install } = require(installerJs);
  return install({
    settings: path.join(HOME, '.claude', 'settings.json'),
    bundledReporter: path.join(ROOT, 'scripts', 'reporter.ps1'),
    reporter: path.join(MONITOR, 'reporter.ps1'),
  });
}

// --- sessions --------------------------------------------------------------------------------

function session(o, nowMs) {
  const dir = projectDir(o.project);
  return {
    version: 1,
    sessionId: o.id,
    projectDir: dir,
    projectName: o.project,
    cwd: dir,
    sessionTitle: o.title ?? null,
    model: 'claude-opus-5-5',
    permissionMode: 'default',
    state: o.state,
    reason: o.reason ?? null,
    tool: o.tool ?? null,
    message: o.message ?? null,
    lastAssistantMessage: o.last ?? null,
    lastEvent: o.event,
    promptId: demoId(`${o.id}:prompt`),
    createdAt: iso7(nowMs - 45 * 60_000),
    updatedAt: iso7(nowMs - o.agoSec * 1000),
    backgroundTasks: 0,
    stateBeforeCompact: null,
    host: { termProgram: 'vscode', windowId: null, claudePid: null, claudeStartedAt: null, parentPid: null },
  };
}

const OVERVIEW_SESSIONS = [
  {
    id: PERMISSION_ID,
    project: 'globex',
    state: 'needs_permission',
    reason: 'Bash',
    tool: 'Bash',
    message: 'Claude needs your permission to use Bash: npm test',
    last: "I'll run the test suite to confirm the fix.",
    event: 'PermissionRequest',
    agoSec: 130,
  },
  {
    id: 'demo-initech-error',
    project: 'initech',
    title: 'Move billing jobs to the queue',
    state: 'error',
    reason: 'rate_limit',
    message: 'Usage limit reached. Your limit resets at 4 PM.',
    event: 'StopFailure',
    agoSec: 14 * 60,
  },
  {
    id: 'demo-acme-working',
    project: 'acme-store',
    title: 'Refactor cart totals to integer cents',
    state: 'working',
    last: 'The checkout summary now formats cents with Intl.NumberFormat.',
    event: 'PostToolBatch',
    agoSec: 40,
  },
  {
    id: 'demo-scratch-working',
    project: LOOSE,
    title: 'Prototype the CSV import script',
    state: 'working',
    event: 'UserPromptSubmit',
    agoSec: 75,
  },
  {
    id: 'demo-blog-idle',
    project: 'blog',
    title: 'Draft the release notes post',
    state: 'idle',
    reason: 'stop',
    last: 'Done: the draft builds and the RSS feed validates.',
    event: 'Stop',
    agoSec: 6 * 60,
  },
];

const QUICK_PICK_EXTRA = [
  {
    id: 'demo-umbrella-question',
    project: 'umbrella',
    title: 'Set up the reporting service',
    state: 'needs_answer',
    reason: 'AskUserQuestion',
    tool: 'AskUserQuestion',
    message: 'Which database should the reporting service use?',
    event: 'PermissionRequest',
    agoSec: 4 * 60 + 20,
  },
];

const notifyKey = (rec) => crypto.createHash('sha256').update(`${rec.state}@${rec.updatedAt}`).digest('hex').slice(0, 16);

/** D23: the dedupe file says "already alerted", so no window alerts this block. */
function preclaim(rec) {
  writeFile(path.join(STATE, 'notified', `${rec.sessionId}.${notifyKey(rec)}`), '');
}

function writeSessions(defs, nowMs) {
  emptyDir(SESSIONS);
  for (const sub of ['notified', 'snoozed', 'answered']) emptyDir(path.join(STATE, sub));
  for (const d of defs) {
    const rec = session(d, nowMs);
    writeJson(path.join(SESSIONS, `${rec.sessionId}.json`), rec);
    preclaim(rec);
  }
}

// --- time tracking (architecture.md 10) ------------------------------------------------------

function atLocal(day, hours, minutes) {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes).getTime();
}

const ymd = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Claude history of one finished turn (D43): idle → working → idle (Stop) → ended. */
function historyLines(project, startMs, endMs) {
  const base = { projectDir: projectDir(project), windowId: null };
  const line = (at, state, reason, event) => JSON.stringify({ v: 1, at: iso7(at), state, reason, event, ...base });
  return [
    line(startMs - 60_000, 'idle', 'startup', 'SessionStart'),
    line(startMs, 'working', null, 'UserPromptSubmit'),
    line(endMs, 'idle', 'stop', 'Stop'),
    line(endMs + 5 * 60_000, 'ended', 'other', 'SessionEnd'),
  ].join('\n') + '\n';
}

function writeTime(nowMs) {
  for (const sub of ['claude', 'derived', 'focus']) emptyDir(path.join(TIME, sub));
  const focus = [];
  const manual = [];
  const cutoff = nowMs - 3 * 60_000; // nothing finished in the future (architecture.md 10.5)
  const today = new Date(nowMs);
  today.setHours(0, 0, 0, 0);
  let n = 0;

  const addClaude = (project, startMs, endMs) => {
    if (startMs >= cutoff) return;
    endMs = Math.min(endMs, cutoff);
    const id = demoId(`claude:${project}:${n++}:${startMs}`);
    writeFile(path.join(TIME, 'claude', `${id}.jsonl`), historyLines(project, startMs, endMs));
  };
  const addFocus = (project, startMs, endMs) => {
    if (startMs >= cutoff) return;
    focus.push(
      JSON.stringify({
        v: 1,
        start: new Date(startMs).toISOString(),
        end: new Date(Math.min(endMs, cutoff)).toISOString(),
        workspaceFile: workspaceFile(project),
        folders: [projectDir(project)],
      }),
    );
  };
  const addManual = (project, startMs, endMs, note) => {
    if (endMs >= cutoff) return;
    const id = demoId(`manual:${project}:${startMs}`);
    const at = new Date(endMs).toISOString();
    manual.push({ id, project, start: new Date(startMs).toISOString(), end: at, note, createdAt: at, updatedAt: at });
  };

  for (let i = REPORT_DAYS - 1; i >= 0; i--) {
    const day = new Date(today);
    day.setDate(today.getDate() - i);
    const dow = day.getDay();
    if (dow === 0 || dow === 6 || i === 6) continue; // weekends and one day off: gaps in the chart
    const r = rng(`${REPORT_PROJECT}:${ymd(day)}`);
    const m = (lo, hi) => Math.round(lo + r() * (hi - lo));
    const t = (h, min) => atLocal(day, h, min);

    // acme-store: you in the editor (focus), Claude working (sometimes while you are away) and calls.
    const f1 = t(9, m(15, 50));
    const f1End = f1 + m(85, 130) * 60_000;
    addFocus(REPORT_PROJECT, f1, f1End);
    const f2 = t(14, m(0, 30));
    const f2End = f2 + m(60, 115) * 60_000;
    addFocus(REPORT_PROJECT, f2, f2End);
    addClaude(REPORT_PROJECT, f1 + m(15, 30) * 60_000, f1 + m(55, 80) * 60_000);
    const c2 = f1End - m(10, 20) * 60_000;
    addClaude(REPORT_PROJECT, c2, c2 + m(30, 55) * 60_000);
    addClaude(REPORT_PROJECT, f2 + m(20, 40) * 60_000, f2End + m(5, 25) * 60_000);
    if (r() < 0.5) {
      const c4 = t(17, m(0, 30));
      addClaude(REPORT_PROJECT, c4, c4 + m(35, 70) * 60_000);
    }
    if (dow === 2) addManual(REPORT_PROJECT, t(12, 0), t(12, m(40, 55)), 'Client call');
    if (dow === 4 && i > 7) addManual(REPORT_PROJECT, t(16, 30), t(17, 30), 'Sprint planning');

    // A little time on other projects, so the report's selector has more than one with data.
    if (dow === 1 || dow === 3) addClaude('globex', t(11, m(0, 30)), t(12, m(0, 40)));
    if (dow === 5) addFocus('blog', t(10, 0), t(11, m(0, 40)));
  }

  writeFile(path.join(TIME, 'focus', 'demo0000000000000000000000000001.jsonl'), focus.join('\n') + '\n');

  // Running timer (D47): `end: null`.
  const timerStart = new Date(nowMs - TIMER_MINUTES * 60_000).toISOString();
  manual.push({
    id: demoId(`timer:${TIMER_PROJECT}`),
    project: TIMER_PROJECT,
    start: timerStart,
    end: null,
    note: null,
    createdAt: timerStart,
    updatedAt: timerStart,
  });
  writeJson(path.join(TIME, 'manual.json'), { version: 1, entries: manual });

  // Last report the day before the range: the report opens on exactly REPORT_DAYS days (architecture.md 10.6).
  const lastEnd = new Date(today);
  lastEnd.setDate(today.getDate() - REPORT_DAYS);
  writeJson(path.join(TIME, 'reports.json'), {
    version: 1,
    projects: { [REPORT_PROJECT]: { lastEnd: ymd(lastEnd), reportedAt: new Date(nowMs).toISOString() } },
  });
  writeJson(path.join(TIME, 'windows.json'), { version: 1, windows: {} });
}

// --- window ----------------------------------------------------------------------------------

function openWindow() {
  const env = isolatedEnv();
  const ws = workspaceFile(OPEN_PROJECT);
  const file = path.join(projectDir(OPEN_PROJECT), OPEN_FILE);
  // Without --new-window: if the instance already has the workspace open, it is focused.
  const child = spawn('code', codeArgs([ws, file]), { env, shell: true, detached: true, stdio: 'ignore' });
  child.unref();
}

/** Resizes the demo window (physical pixels). Add-Type is fine here: this is not the reporter. */
function resizeWindow(size) {
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(size);
  if (!m) throw new Error(`--size expects WxH, e.g. 1280x800 (got "${size}")`);
  const script = `
Add-Type -Namespace Demo -Name Win -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int w, int ht, bool r); [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);'
[void][Demo.Win]::SetProcessDPIAware()
for ($i = 0; $i -lt 40; $i++) {
  $p = Get-Process Code -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like '*${OPEN_PROJECT} (Workspace)*' } | Select-Object -First 1
  if ($p) { [void][Demo.Win]::ShowWindow($p.MainWindowHandle, 9); [void][Demo.Win]::MoveWindow($p.MainWindowHandle, 40, 40, ${m[1]}, ${m[2]}, $true); exit 0 }
  Start-Sleep -Milliseconds 500
}
exit 1`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', windowsHide: true });
  console.log(r.status === 0 ? `Window resized to ${size}.` : 'Could not find the demo window to resize it.');
}

// --- commands --------------------------------------------------------------------------------

function setup(scenario, opts) {
  const vsix = vsixPath();
  if (opts.open && !fs.existsSync(vsix)) {
    console.error(`No ${vsix}. Run "make package" first.`);
    process.exit(1);
  }
  for (const dir of [HOME, USER_DATA, EXTENSIONS, path.join(HOME, 'AppData', 'Roaming'), path.join(HOME, 'AppData', 'Local')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (opts.open && (opts.reinstall || !extensionInstalled())) {
    console.log(`Installing ${path.basename(vsix)} in the demo instance...`);
    const r = spawnSync('code', codeArgs(['--install-extension', vsix, '--force']), { env: isolatedEnv(), shell: true, stdio: 'inherit' });
    if (r.status !== 0) {
      console.error('Could not install the .vsix (is the "code" command on PATH?).');
      process.exit(1);
    }
  }

  const nowMs = Date.now();
  writeProjects();
  writeSettings();
  installHooks();
  writeSessions(scenario === 'quick-pick' ? [...OVERVIEW_SESSIONS, ...QUICK_PICK_EXTRA] : OVERVIEW_SESSIONS, nowMs);
  writeTime(nowMs);
  if (!opts.open) {
    console.log(`Data written to ${BASE} (--no-open: VS Code not opened).`);
    return;
  }
  openWindow();
  if (opts.size) {
    sleep(1500);
    resizeWindow(opts.size);
  }

  console.log(`\nScenario "${scenario}" ready in ${BASE}`);
  console.log(`Times are relative to now (timer ${Math.floor(TIMER_MINUTES / 60)}:${String(TIMER_MINUTES % 60).padStart(2, '0')}, permission "2m"): run it again right before capturing.`);
  if (scenario === 'overview') {
    console.log('  overview.png     expand globex in the tree; status bar shows bell 1, warning 1, sync 2, check 1 and the timer.');
    console.log(`  time-report.png  palette > "Projects Monitor: Show Time Report" (${REPORT_PROJECT}, last ${REPORT_DAYS} days), turn the breakdown on.`);
    console.log('  notifications    node scripts/demo-scenario.js trigger            (in-app, with the window focused)');
    console.log('                   node scripts/demo-scenario.js trigger --delay 8  (then click the desktop: Windows toast)');
  } else {
    console.log('  quick-pick.png   press Ctrl+Alt+M in the demo window.');
  }
  console.log('When done: node scripts/demo-scenario.js --remove');
}

function trigger(delaySec) {
  const file = path.join(SESSIONS, `${PERMISSION_ID}.json`);
  if (!fs.existsSync(file)) {
    console.error('No demo session to trigger: run the overview scenario first.');
    process.exit(1);
  }
  for (let s = delaySec; s > 0; s--) {
    process.stdout.write(`\rAlert in ${s} s... `);
    sleep(1000);
  }
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  rec.state = 'needs_permission';
  rec.updatedAt = iso7(Date.now()); // new dedupe key (D23): the block is alerted again
  writeJson(file, rec);
  console.log('\rPermission re-stamped: the focused demo window shows the notification (it closes after 10 s with focus, D53);');
  console.log('with no VS Code window focused for 3 s, a Windows toast goes out instead (D39).');
}

/**
 * VS Code processes of the demo instance: `Code.exe` whose command line names its --user-data-dir.
 * Only `Code.exe`: a shell that merely mentions the folder (this one, or a terminal) is left alone.
 */
function demoProcesses() {
  const needle = USER_DATA.replace(/'/g, "''");
  const script =
    "$OutputEncoding = [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false); " +
    `$n = '${needle}'; ` +
    "Get-CimInstance Win32_Process -Filter \"Name = 'Code.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($n, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | " +
    "ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.Name }";
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
    return out
      .split(/\r?\n/)
      .map((l) => /^(\d+) (.+)$/.exec(l.trim()))
      .filter(Boolean)
      .map((x) => ({ pid: Number(x[1]), name: x[2] }))
      .filter((p) => p.pid !== process.pid);
  } catch {
    return [];
  }
}

function remove() {
  if (!fs.existsSync(BASE)) {
    console.log(`Nothing to remove (${BASE} does not exist).`);
    return;
  }
  const procs = demoProcesses();
  for (const p of procs) {
    try {
      process.kill(p.pid);
      console.log(`Stopped ${p.name} (${p.pid})`);
    } catch {
      // Already gone.
    }
  }
  if (procs.length) sleep(1500);
  for (let i = 0; i < 10; i++) {
    try {
      fs.rmSync(BASE, { recursive: true, force: true });
      console.log(`Deleted ${BASE}`);
      return;
    } catch (err) {
      if (i === 9) {
        console.error(`Could not delete ${BASE}: ${err.message}. Close the demo VS Code window and try again.`);
        process.exit(1);
      }
      sleep(500);
    }
  }
}

if (process.platform !== 'win32') {
  console.error('Windows only.');
  process.exit(1);
}
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const cmd = args.find((a) => !a.startsWith('--') && a !== flag('--size') && a !== flag('--delay')) ?? 'overview';
if (args.includes('--remove')) remove();
else if (cmd === 'trigger') trigger(Number(flag('--delay') ?? 0) || 0);
else if (cmd === 'overview' || cmd === 'quick-pick') setup(cmd, { size: flag('--size'), reinstall: args.includes('--reinstall'), open: !args.includes('--no-open') });
else {
  console.error(`Unknown scenario "${cmd}". Use overview, quick-pick, trigger or --remove.`);
  process.exit(1);
}
