// Alerts outside VS Code and priority projects (D39, D40).
// Pure decisions (shared focus, channel, priority, toast XML) and the launch of
// `scripts/alert.ps1`. No `vscode`.

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { RegistryEntry } from './navigation';

/** Grace period without focus before considering that no window is focused (D39). */
export const FOCUS_GRACE_MS = 3000;

/** VS Code's AppUserModelID: the toast shows its name and icon (spike S14). */
export const VSCODE_AUMID = 'Microsoft.VisualStudioCode';

export const TOAST_GROUP = 'projects-monitor';

const TOAST_TEXT_MAX = 250;

export interface OwnFocus {
  windowId: string;
  focused: boolean;
  changedAtMs: number;
}

export interface NoFocusResult {
  /** No window focused for at least the grace period. */
  none: boolean;
  /** If all are unfocused but the grace period has not elapsed yet: how long is left (ms). Otherwise, 0. */
  waitMs: number;
}

/**
 * Is no VS Code window focused? (architecture.md 7.10). Looks at the live entries of the
 * registry; this window's entry is replaced by its real state. An entry without `focused`
 * (older version) counts as unfocused and without a timestamp.
 */
export function noWindowFocused(
  entries: Iterable<RegistryEntry>,
  own: OwnFocus,
  nowMs: number,
  isAlive: (pid: number) => boolean,
  graceMs = FOCUS_GRACE_MS,
): NoFocusResult {
  if (own.focused) return { none: false, waitMs: 0 };
  let latest = own.changedAtMs;
  for (const e of entries) {
    if (e.windowId === own.windowId) continue;
    if (e.pid !== null && !isAlive(e.pid)) continue;
    if (e.focused === true) return { none: false, waitMs: 0 };
    if (e.focusChangedAtMs !== undefined && e.focusChangedAtMs > latest) latest = e.focusChangedAtMs;
  }
  const elapsed = nowMs - latest;
  return elapsed >= graceMs ? { none: true, waitMs: 0 } : { none: false, waitMs: graceMs - elapsed };
}

export type AlertChannel = 'notification' | 'toast' | 'wait';

/** Alert channel (table in architecture.md 7.10). */
export function chooseChannel(thisFocused: boolean, noneFocused: boolean, toastEnabled: boolean): AlertChannel {
  if (thisFocused) return 'notification';
  return noneFocused && toastEnabled ? 'toast' : 'wait';
}

/** Is the project in `priorityProjects`? By name, case-insensitive (D40). */
export function isPriority(name: string, list: readonly string[]): boolean {
  const n = name.trim().toLowerCase();
  return !!n && list.some((x) => typeof x === 'string' && x.trim().toLowerCase() === n);
}

/** Adds or removes the project from the list; keeps the rest as is. */
export function togglePriority(list: readonly string[], name: string): string[] {
  if (isPriority(name, list)) {
    const n = name.trim().toLowerCase();
    return list.filter((x) => typeof x !== 'string' || x.trim().toLowerCase() !== n);
  }
  return [...list, name.trim()];
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function isValidSessionId(id: string | null | undefined): id is string {
  return !!id && SESSION_ID.test(id);
}

/** URI opened by clicking the toast: `vscode://<extension>/focus?session=<id>`. */
export function focusUri(scheme: string, extensionId: string, sessionId: string): string {
  return `${scheme}://${extensionId}/focus?session=${encodeURIComponent(sessionId)}`;
}

/** `session` of a `/focus` URI, validated; `null` if the URI is not a focus URI or the id is invalid. */
export function sessionFromFocusUri(uriPath: string, query: string): string | null {
  if (uriPath.replace(/\/+$/, '') !== '/focus') return null;
  const id = new URLSearchParams(query).get('session');
  return isValidSessionId(id) ? id : null;
}

export function escapeXml(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function clip(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > TOAST_TEXT_MAX ? one.slice(0, TOAST_TEXT_MAX - 1) + '…' : one;
}

/** Toast XML (spike S14): always silent; the sound for priority projects is played separately (D40). */
export function toastXml(title: string, body: string, launchUri: string): string {
  const lines = [title, body].filter((x) => x && x.trim()).map((x) => `<text>${escapeXml(clip(x))}</text>`);
  return (
    `<toast activationType="protocol" launch="${escapeXml(launchUri)}">` +
    `<visual><binding template="ToastGeneric">${lines.join('')}</binding></visual>` +
    '<audio silent="true"/>' +
    '</toast>'
  );
}

export interface AlertRequest {
  toast: { aumid: string; xml: string; tag: string; group: string } | null;
  sound: string | null;
}

/** Sound path, if it exists; `null` disables the sound. */
export function resolveSound(expanded: string | null, exists: (p: string) => boolean = fs.existsSync): string | null {
  if (!expanded || path.extname(expanded).toLowerCase() !== '.wav') return null;
  return exists(expanded) ? expanded : null;
}

/**
 * Launches `alert.ps1` hidden, with the request on stdin. Resolves `true` if it exited with 0
 * (the toast, if any, was shown). Never rejects.
 */
export function runAlert(script: string, req: AlertRequest, timeoutMs = 15_000): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (!done) {
        done = true;
        resolve(ok);
      }
    };
    try {
      const p = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
        { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] },
      );
      const timer = setTimeout(() => {
        p.kill();
        finish(false);
      }, timeoutMs);
      p.on('error', () => {
        clearTimeout(timer);
        finish(false);
      });
      p.on('close', (code) => {
        clearTimeout(timer);
        finish(code === 0);
      });
      p.stdin?.on('error', () => undefined);
      p.stdin?.end(JSON.stringify(req), 'utf8');
    } catch {
      finish(false);
    }
  });
}
