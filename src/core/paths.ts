// Location of the shared store (architecture.md 4.1).

import * as os from 'os';
import * as path from 'path';

export interface MonitorPaths {
  root: string;
  /** Installed copy of the reporter (architecture.md 4.1). */
  reporter: string;
  /** Claude Code's global settings.json (honors `CLAUDE_CONFIG_DIR`). */
  claudeSettings: string;
  sessions: string;
  state: string;
  windows: string;
  notified: string;
  snoozed: string;
  /** "Probably answered" marks (D52). */
  answered: string;
  liveness: string;
  livenessLock: string;
  /** Time tracking (architecture.md 10). */
  time: string;
  /** Reporter state history (D43). */
  timeClaude: string;
  /** Leader's derived closures (D44). */
  timeDerived: string;
  /** Focus spans per window (D46). */
  timeFocus: string;
  /** `windowId` → workspace (D45). */
  timeWindows: string;
  timeWindowsLock: string;
  /** Manual time and its lock (D47). */
  timeManual: string;
  timeManualLock: string;
  /** Last report per project and its lock (D48). */
  timeReports: string;
  timeReportsLock: string;
}

/** `PROJECTS_MONITOR_ROOT` is only for tests, same as in the reporter. */
export function monitorPaths(env: NodeJS.ProcessEnv = process.env): MonitorPaths {
  const root = env.PROJECTS_MONITOR_ROOT || path.join(os.homedir(), '.claude', 'projects-monitor');
  const state = path.join(root, 'state');
  const claudeDir = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const time = path.join(root, 'time');
  return {
    time,
    timeClaude: path.join(time, 'claude'),
    timeDerived: path.join(time, 'derived'),
    timeFocus: path.join(time, 'focus'),
    timeWindows: path.join(time, 'windows.json'),
    timeWindowsLock: path.join(time, 'windows.lock'),
    timeManual: path.join(time, 'manual.json'),
    timeManualLock: path.join(time, 'manual.lock'),
    timeReports: path.join(time, 'reports.json'),
    timeReportsLock: path.join(time, 'reports.lock'),
    root,
    reporter: path.join(root, 'reporter.ps1'),
    claudeSettings: path.join(claudeDir, 'settings.json'),
    sessions: path.join(root, 'sessions'),
    state,
    windows: path.join(state, 'windows'),
    notified: path.join(state, 'notified'),
    snoozed: path.join(state, 'snoozed'),
    answered: path.join(state, 'answered'),
    liveness: path.join(state, 'liveness.json'),
    livenessLock: path.join(state, 'liveness.lock'),
  };
}
