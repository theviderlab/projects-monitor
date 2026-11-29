// Check Setup (D62): gathers what can make the tree stay empty and explains it. No `vscode` (D26).
//
// The facts are collected by the extension (`src/setupCheck.ts`) and by the helpers here;
// `diagnose` and `formatReport` are pure.

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { relativeTime } from './format';
import { HooksStatus } from './hooks';
import { ReporterInfo, SettingsInfo } from './installer';
import { SelfTestResult } from './selfTest';
import { S } from './strings';

export interface PowerShellInfo {
  /** Scope → policy, as `Get-ExecutionPolicy -List` prints them (MachinePolicy, UserPolicy, Process, CurrentUser, LocalMachine). */
  policies: Record<string, string>;
  languageMode: string | null;
  version: string | null;
}

export interface SetupFacts {
  extensionVersion: string;
  vscodeVersion: string;
  osRelease: string;
  arch: string;
  /** User profile, replaced by `~` in the report so it can be pasted into an issue. */
  home: string;
  dataDir: string;
  /** `marker`: a file Claude Code creates (see `findClaudeCode`), or null. */
  claude: { marker: string | null; extensionVersion: string | null };
  settingsPath: string;
  settings: SettingsInfo;
  reporterPath: string;
  reporter: ReporterInfo;
  /** null: powershell.exe could not be run. */
  powershell: PowerShellInfo | null;
  /** null: skipped because the reporter is not installed. */
  selfTest: SelfTestResult | null;
  selfTestTimeoutSeconds: number;
  /** Last write to any session file (ms), or null if there are none. */
  lastEventMs: number | null;
  nowMs: number;
}

export type FindingLevel = 'ok' | 'info' | 'warning' | 'error';

export interface Finding {
  level: FindingLevel;
  text: string;
}

/** Policies that `-ExecutionPolicy Bypass` cannot override when Group Policy sets them. */
const BLOCKING_POLICIES = new Set(['restricted', 'allsigned', 'default']);
const GPO_SCOPES = ['MachinePolicy', 'UserPolicy'];

/** Script for `powershell.exe -Command`: one `key value` line per fact. */
export const POWERSHELL_INFO_SCRIPT =
  "Get-ExecutionPolicy -List | ForEach-Object { 'policy {0} {1}' -f $_.Scope, $_.ExecutionPolicy }; " +
  "'language ' + $ExecutionContext.SessionState.LanguageMode; " +
  "'version ' + $PSVersionTable.PSVersion";

export function parsePowerShellInfo(stdout: string): PowerShellInfo | null {
  const info: PowerShellInfo = { policies: {}, languageMode: null, version: null };
  let any = false;
  for (const line of stdout.split(/\r?\n/)) {
    let m = /^policy (\S+) (\S+)\s*$/.exec(line.trim());
    if (m) {
      info.policies[m[1]] = m[2];
      any = true;
      continue;
    }
    m = /^(language|version) (\S+)\s*$/.exec(line.trim());
    if (m) {
      if (m[1] === 'language') info.languageMode = m[2];
      else info.version = m[2];
      any = true;
    }
  }
  return any ? info : null;
}

/**
 * `env` without `PSModulePath`, so Windows PowerShell 5.1 builds its default. When VS Code is
 * started from PowerShell 7 (`code .` in a `pwsh` terminal, or a GitHub Actions step), the
 * inherited value lists PowerShell 7's modules first and 5.1 can't autoload
 * `Microsoft.PowerShell.Security`: `Get-ExecutionPolicy` fails and the policies go missing.
 * The reporter only uses core cmdlets, which 5.1 loads from `$PSHOME`, so the hooks don't need it.
 */
export function windowsPowerShellEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() !== 'psmodulepath') out[key] = value;
  }
  return out;
}

/** Runs `POWERSHELL_INFO_SCRIPT` with the same switches as the hook. null if it fails. */
export function queryPowerShell(timeoutMs = 15_000): Promise<PowerShellInfo | null> {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', POWERSHELL_INFO_SCRIPT],
      { windowsHide: true, timeout: timeoutMs, env: windowsPowerShellEnv(process.env) },
      (err, stdout) => resolve(err && !stdout ? null : parsePowerShellInfo(String(stdout))),
    );
  });
}

/**
 * A file that only Claude Code creates, or null. `~/.claude` itself does not count: Projects
 * Monitor creates it for its own data folder. Global config `.claude.json` (in the profile, or in
 * `CLAUDE_CONFIG_DIR` when set), the transcripts folder `projects`, or the native installer's
 * `~/.local/bin/claude.exe`.
 */
export async function findClaudeCode(home: string, claudeDir: string): Promise<string | null> {
  const candidates = [
    path.join(home, '.claude.json'),
    path.join(claudeDir, '.claude.json'),
    path.join(claudeDir, 'projects'),
    path.join(home, '.local', 'bin', 'claude.exe'),
  ];
  for (const file of candidates) {
    try {
      await fs.promises.access(file);
      return file;
    } catch {
      // Not there.
    }
  }
  return null;
}

/** Last write to a session file in `dir` (ms), or null. */
export async function lastSessionEventMs(dir: string): Promise<number | null> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return null;
  }
  let last: number | null = null;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const { mtimeMs } = await fs.promises.stat(path.join(dir, name));
      if (last === null || mtimeMs > last) last = mtimeMs;
    } catch {
      // Deleted meanwhile.
    }
  }
  return last;
}

/** The Group Policy that decides, if any: the first scope with a value other than Undefined. */
export function groupPolicy(info: PowerShellInfo): { scope: string; policy: string } | null {
  for (const scope of GPO_SCOPES) {
    const policy = info.policies[scope];
    if (policy && policy.toLowerCase() !== 'undefined') return { scope, policy };
  }
  return null;
}

function hooksFinding(status: HooksStatus): Finding {
  if (status === 'current') return { level: 'ok', text: S.setupHooksCurrent };
  if (status === 'outdated') return { level: 'warning', text: S.setupHooksOutdated };
  return { level: 'error', text: S.setupHooksMissing };
}

export function diagnose(f: SetupFacts): Finding[] {
  const out: Finding[] = [];

  if (f.claude.extensionVersion) out.push({ level: 'ok', text: S.setupClaudeExtension(f.claude.extensionVersion) });
  else if (f.claude.marker) out.push({ level: 'ok', text: S.setupClaudeFound(f.claude.marker) });
  else out.push({ level: 'warning', text: S.setupClaudeMissing });

  if (f.settings.error) {
    out.push({ level: 'error', text: S.setupSettingsUnreadable(f.settingsPath, f.settings.error) });
  } else {
    if (f.settings.disableAllHooks) out.push({ level: 'error', text: S.setupDisableAllHooks(f.settingsPath) });
    out.push(hooksFinding(f.settings.status));
  }

  if (!f.reporter.exists) {
    if (f.settings.status !== 'none') out.push({ level: 'error', text: S.setupReporterMissing(f.reporterPath) });
  } else if (!f.reporter.matchesBundled) {
    out.push({ level: 'warning', text: S.setupReporterDiffers });
  } else {
    out.push({ level: 'ok', text: S.setupReporterCurrent(f.reporterPath) });
  }

  if (!f.powershell) {
    out.push({ level: 'error', text: S.setupPowerShellUnavailable });
  } else {
    const gpo = groupPolicy(f.powershell);
    const blocked = gpo !== null && BLOCKING_POLICIES.has(gpo.policy.toLowerCase());
    if (blocked) out.push({ level: 'error', text: S.setupPolicyBlocked(gpo!.policy, gpo!.scope) });
    const mode = f.powershell.languageMode;
    if (mode && mode !== 'FullLanguage') out.push({ level: 'error', text: S.setupLanguageMode(mode) });
    if (!blocked && (!mode || mode === 'FullLanguage')) {
      out.push({ level: 'ok', text: S.setupPowerShellOk(f.powershell.version ?? '?', gpo ? `${gpo.scope} ${gpo.policy}` : null) });
    }
  }

  if (!f.selfTest) out.push({ level: 'info', text: S.setupSelfTestSkipped });
  else if (f.selfTest.ok) out.push({ level: 'ok', text: S.setupSelfTestOk(f.selfTest.ms) });
  else out.push({ level: 'error', text: S.setupSelfTestFailed(S.selfTestReason(f.selfTest.reason, f.selfTestTimeoutSeconds), f.selfTest.detail) });

  if (f.lastEventMs === null) out.push({ level: 'info', text: S.setupNoEvents });
  else {
    const ago = f.nowMs - f.lastEventMs;
    out.push({ level: 'info', text: ago < 60_000 ? S.setupLastEventNow : S.setupLastEvent(relativeTime(ago)) });
  }

  return out;
}

export function problemCount(findings: readonly Finding[]): number {
  return findings.filter((x) => x.level === 'error' || x.level === 'warning').length;
}

/**
 * Replaces the user profile with `~` (case-insensitive, as Windows paths are), only as a
 * whole path component: `C:\Users\ana` does not touch `C:\Users\anabel`.
 */
export function maskHome(text: string, home: string): string {
  const trimmed = home.replace(/[\\/]+$/, '');
  if (!trimmed) return text;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`${escaped}(?![^\\\\/\\s)'",:])`, 'gi'), '~');
}

const MARK: Record<FindingLevel, string> = { ok: '✓', info: 'ℹ', warning: '⚠', error: '✗' };

function stamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function formatReport(f: SetupFacts, findings: readonly Finding[]): string {
  const problems = problemCount(findings);
  const lines = [
    S.setupReportTitle(stamp(f.nowMs)),
    `Projects Monitor ${f.extensionVersion} · VS Code ${f.vscodeVersion} · Windows ${f.osRelease} (${f.arch})`,
    S.setupSettingsLine(f.settingsPath),
    S.setupDataLine(f.dataDir),
    '',
    ...findings.map((x) => `${MARK[x.level]} ${x.text}`),
    '',
    problems ? S.setupProblems(problems) : S.setupAllGood,
  ];
  return maskHome(lines.join('\n'), f.home) + '\n';
}
