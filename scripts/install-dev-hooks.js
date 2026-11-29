// Installs (or removes with --remove) the reporter with the hooks from architecture.md 6, but in
// THIS project's .claude/settings.local.json, for manual testing during development.
// It does not touch ~/.claude/settings.json: that is what the extension's command does.
// Copies scripts/reporter.ps1 to %USERPROFILE%\.claude\projects-monitor\ (architecture.md 4.1) and enables
// the debug log (PROJECTS_MONITOR_DEBUG=1) via "env". Running it again updates the copy.
// Usage: node scripts/install-dev-hooks.js [--remove]
const fs = require('fs');
const path = require('path');
const os = require('os');

const projectDir = path.resolve(__dirname, '..');
const settingsPath = path.join(projectDir, '.claude', 'settings.local.json');
const targetDir = path.join(os.homedir(), '.claude', 'projects-monitor');
const reporter = path.join(targetDir, 'reporter.ps1');
const remove = process.argv.includes('--remove');

const hook = {
  type: 'command',
  command: 'powershell.exe',
  args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', reporter],
  async: true,
};
const hookEnd = { ...hook, async: false, timeout: 5 };

const GROUPS = {
  SessionStart: [{ matcher: 'startup|resume|clear|compact|fork', hooks: [hook] }],
  UserPromptSubmit: [{ hooks: [hook] }],
  PreToolUse: [{ matcher: 'AskUserQuestion|ExitPlanMode', hooks: [hook] }],
  PermissionRequest: [{ hooks: [hook] }],
  Notification: [{ matcher: 'permission_prompt|idle_prompt|elicitation_dialog|agent_needs_input', hooks: [hook] }],
  PostToolBatch: [{ hooks: [hook] }],
  Stop: [{ hooks: [hook] }],
  StopFailure: [{ hooks: [hook] }],
  SessionEnd: [{ hooks: [hookEnd] }],
};

const isOurs = (group) =>
  (group.hooks || []).some((h) => (h.args || []).some((a) => path.resolve(String(a)).toLowerCase() === reporter.toLowerCase()));

let settings = {};
if (fs.existsSync(settingsPath)) settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
settings.hooks = settings.hooks || {};

for (const ev of Object.keys(settings.hooks)) {
  settings.hooks[ev] = settings.hooks[ev].filter((g) => !isOurs(g));
  if (settings.hooks[ev].length === 0) delete settings.hooks[ev];
}
if (settings.env) {
  delete settings.env.PROJECTS_MONITOR_DEBUG;
  if (Object.keys(settings.env).length === 0) delete settings.env;
}

if (!remove) {
  fs.mkdirSync(targetDir, { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'reporter.ps1'), reporter);
  for (const [ev, groups] of Object.entries(GROUPS)) {
    (settings.hooks[ev] = settings.hooks[ev] || []).push(...groups);
  }
  settings.env = { ...(settings.env || {}), PROJECTS_MONITOR_DEBUG: '1' };
}
if (Object.keys(settings.hooks).length === 0) delete settings.hooks;

const json = JSON.stringify(settings, null, 2) + '\n';
JSON.parse(json);
fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
fs.writeFileSync(settingsPath, json, 'utf8');
console.log(`${remove ? 'Removed' : 'Installed'} reporter hooks in ${settingsPath}`);
if (!remove) console.log(`Reporter: ${reporter}`);
