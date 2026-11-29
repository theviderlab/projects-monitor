// Reporter self-test (D61). No `vscode` (D26).
//
// Runs the installed reporter exactly as the hook does (same command and arguments, architecture.md 6)
// with a synthetic event, writing to a temporary root (PROJECTS_MONITOR_ROOT), and checks that the
// session file appears. A single run catches what would otherwise leave the tree silently empty:
// an Execution Policy set by Group Policy (which beats `-ExecutionPolicy Bypass`), an antivirus
// block, Constrained Language Mode, a missing powershell.exe or a path that does not resolve.

import { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { reporterHook } from './hooks';

export type SelfTestFailure =
  | 'no-powershell'
  | 'execution-policy'
  | 'antivirus'
  | 'timeout'
  | 'exit-code'
  | 'reporter-error'
  | 'no-session';

export type SelfTestResult = { ok: true; ms: number } | { ok: false; reason: SelfTestFailure; detail: string };

/** What a run left behind; `evaluateSelfTest` turns it into a result. */
export interface SelfTestRun {
  /** Error from `spawn` itself (e.g. ENOENT), if the process never started. */
  spawnError?: string;
  timedOut: boolean;
  exitCode: number | null;
  stderr: string;
  /** `state` of the session file, or null if there is none or it is unreadable. */
  sessionState: string | null;
  /** Content of the reporter's debug log, or '' if there is none. */
  log: string;
  ms: number;
}

/** Event sent by the self-test: a UserPromptSubmit without prompt text, so the expected state is `working`. */
export function selfTestEvent(sessionId: string, cwd: string): string {
  return JSON.stringify({ session_id: sessionId, hook_event_name: 'UserPromptSubmit', cwd, permission_mode: 'default' });
}

/**
 * Environment for the run: the extension host's, without anything from Claude Code or the
 * monitor that would change where or how the reporter writes, plus the temporary root and the
 * debug log (only inside that root).
 */
export function selfTestEnv(base: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (/^(CLAUDE_|PROJECTS_MONITOR_|TERM_PROGRAM$)/i.test(k)) continue;
    env[k] = v;
  }
  env.PROJECTS_MONITOR_ROOT = root;
  env.PROJECTS_MONITOR_DEBUG = '1';
  return env;
}

function firstLines(text: string, max = 3): string {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, max)
    .join(' ');
}

/** Classifies a run. PowerShell's own refusal messages are matched in English (the text is shown as is). */
export function evaluateSelfTest(run: SelfTestRun): SelfTestResult {
  if (run.spawnError !== undefined) return { ok: false, reason: 'no-powershell', detail: run.spawnError };
  if (run.sessionState === 'working') return { ok: true, ms: run.ms };
  const stderr = firstLines(run.stderr);
  if (/malicious content|antivirus/i.test(run.stderr)) return { ok: false, reason: 'antivirus', detail: stderr };
  if (/about_Execution_Policies|not digitally signed|running scripts is disabled|PSSecurityException|UnauthorizedAccess/i.test(run.stderr)) {
    return { ok: false, reason: 'execution-policy', detail: stderr };
  }
  if (run.timedOut) return { ok: false, reason: 'timeout', detail: stderr };
  const errors = run.log.split(/\r?\n/).filter((l) => /\] (error|history append failed)/.test(l));
  if (errors.length) return { ok: false, reason: 'reporter-error', detail: errors[0].replace(/^\S+ \[\d+\] /, '') };
  if (run.exitCode !== 0) return { ok: false, reason: 'exit-code', detail: `exit code ${run.exitCode}${stderr ? `: ${stderr}` : ''}` };
  return {
    ok: false,
    reason: 'no-session',
    detail: run.sessionState === null ? stderr || firstLines(run.log) : `state ${run.sessionState}`,
  };
}

export interface SelfTestOptions {
  timeoutMs?: number;
  /** Parent of the temporary root (default `os.tmpdir()`). */
  tmpDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Replaces `powershell.exe` (tests). */
  command?: string;
}

function readOr(file: string, fallback: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return fallback;
  }
}

/** Runs the reporter at `reporterPath` once and says whether it works. Never throws. */
export async function runSelfTest(reporterPath: string, opts: SelfTestOptions = {}): Promise<SelfTestResult> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  let root: string;
  try {
    root = await fs.promises.mkdtemp(path.join(opts.tmpDir ?? os.tmpdir(), 'projects-monitor-selftest-'));
  } catch (err) {
    return { ok: false, reason: 'no-session', detail: `temporary folder: ${(err as Error).message}` };
  }
  const sessionId = `selftest-${randomBytes(6).toString('hex')}`;
  const hook = reporterHook(reporterPath);
  const started = Date.now();
  try {
    const partial = await new Promise<Omit<SelfTestRun, 'sessionState' | 'log' | 'ms'>>((resolve) => {
      let stderr = '';
      let settled = false;
      const done = (r: Omit<SelfTestRun, 'sessionState' | 'log' | 'ms'>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      const child = spawn(opts.command ?? (hook.command as string), hook.args as string[], {
        env: selfTestEnv(opts.env ?? process.env, root),
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      const timer = setTimeout(() => {
        child.kill();
        done({ timedOut: true, exitCode: null, stderr });
      }, timeoutMs);
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d: string) => (stderr += d));
      child.on('error', (err) => done({ spawnError: err.message, timedOut: false, exitCode: null, stderr }));
      child.on('close', (code) => done({ timedOut: false, exitCode: code, stderr }));
      child.stdin.on('error', () => undefined); // The process may die before reading stdin.
      child.stdin.end(selfTestEvent(sessionId, root), 'utf8');
    });
    let sessionState: string | null = null;
    try {
      const s = JSON.parse(readOr(path.join(root, 'sessions', `${sessionId}.json`), 'null'));
      if (s && typeof s.state === 'string') sessionState = s.state;
    } catch {
      // Unreadable: counts as missing.
    }
    return evaluateSelfTest({
      ...partial,
      sessionState,
      log: readOr(path.join(root, 'logs', 'reporter.log'), ''),
      ms: Date.now() - started,
    });
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}
