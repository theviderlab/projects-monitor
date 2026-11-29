// Process queries for the liveness check (architecture.md 4.3, D15, D22).

import { execFile } from 'child_process';

/** `process.kill(pid, 0)`: `EPERM` means it exists but belongs to another user or is elevated. */
export function processExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Start time (ms UTC) of several processes in a single `powershell.exe`. Node does not
 * expose it and `wmic` no longer exists on Windows 11 (D22). A PID without data (does not exist
 * or access denied) is left out of the map. If PowerShell fails, returns `null`.
 */
export function processStartTimes(pids: readonly number[], timeoutMs = 15_000): Promise<Map<number, number> | null> {
  const ids = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  if (!ids.length) return Promise.resolve(new Map());
  const script =
    `Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { ` +
    `try { '{0} {1}' -f $_.Id, $_.StartTime.ToUniversalTime().ToString('o') } catch { } }`;
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: timeoutMs },
      (err, stdout) => {
        // Get-Process exits with a non-zero code if any PID does not exist: only stdout matters.
        if (err && !stdout) return resolve(null);
        resolve(parseStartTimes(stdout));
      },
    );
  });
}

export function parseStartTimes(stdout: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
    if (!m) continue;
    const ms = Date.parse(m[2]);
    if (!Number.isNaN(ms)) out.set(Number(m[1]), ms);
  }
  return out;
}
