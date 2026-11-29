// Hook contract (architecture.md 6) and idempotent merge into settings.json.

import * as path from 'path';

type Json = unknown;
type Settings = Record<string, Json>;
type HookGroup = { matcher?: string; hooks?: Json[] } & Record<string, Json>;

export const REPORTER_SUFFIX_RE = /[\\/]projects-monitor[\\/]reporter\.ps1$/i;

export function reporterHook(reporterPath: string, end = false): Record<string, Json> {
  const hook: Record<string, Json> = {
    type: 'command',
    command: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', reporterPath],
    async: !end,
  };
  // Synchronous SessionEnd: an async hook dies when Claude closes (D8, spike S8).
  if (end) hook.timeout = 5;
  return hook;
}

/** Groups per event (architecture.md 6). */
export function hookGroups(reporterPath: string): Record<string, HookGroup[]> {
  const h = reporterHook(reporterPath);
  return {
    SessionStart: [{ matcher: 'startup|resume|clear|compact|fork', hooks: [h] }],
    UserPromptSubmit: [{ hooks: [h] }],
    PreToolUse: [{ matcher: 'AskUserQuestion|ExitPlanMode', hooks: [h] }],
    PermissionRequest: [{ hooks: [h] }],
    Notification: [{ matcher: NOTIFICATION_MATCHER, hooks: [h] }],
    PostToolBatch: [{ hooks: [h] }],
    Stop: [{ hooks: [h] }],
    StopFailure: [{ hooks: [h] }],
    PreCompact: [{ hooks: [h] }],
    PostCompact: [{ hooks: [h] }],
    SessionEnd: [{ hooks: [reporterHook(reporterPath, true)] }],
  };
}

export const NOTIFICATION_MATCHER =
  'permission_prompt|idle_prompt|elicitation_dialog|agent_needs_input|' +
  'quota_auto_resume_fired|quota_auto_resume_stale|quota_auto_resume_disabled';

function isObject(v: Json): v is Record<string, Json> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Does this hook run our reporter? (exact path or any `...\projects-monitor\reporter.ps1`). */
export function isOwnHook(hook: Json, reporterPath: string): boolean {
  if (!isObject(hook)) return false;
  const target = path.win32.resolve(reporterPath).toLowerCase();
  const parts = [hook.command, ...(Array.isArray(hook.args) ? hook.args : [])];
  return parts.some(
    (a) => typeof a === 'string' && (path.win32.resolve(a).toLowerCase() === target || REPORTER_SUFFIX_RE.test(a.trim())),
  );
}

/** Removes our hooks; a group left without hooks is removed; so is an empty event. */
function stripOwn(hooks: Record<string, Json>, reporterPath: string): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      out[event] = groups; // Unknown shape: not ours, left alone.
      continue;
    }
    const kept: Json[] = [];
    for (const g of groups) {
      if (!isObject(g) || !Array.isArray(g.hooks)) {
        kept.push(g);
        continue;
      }
      const own = g.hooks.filter((h) => isOwnHook(h, reporterPath));
      if (!own.length) kept.push(g);
      else if (own.length < g.hooks.length) kept.push({ ...g, hooks: g.hooks.filter((h) => !isOwnHook(h, reporterPath)) });
    }
    if (kept.length) out[event] = kept;
  }
  return out;
}

export interface MergeResult {
  settings: Settings;
  changed: boolean;
}

export class InvalidSettingsError extends Error {}

function hooksOf(settings: Settings): Record<string, Json> {
  if (settings.hooks === undefined) return {};
  if (!isObject(settings.hooks)) throw new InvalidSettingsError('"hooks" is not an object');
  return settings.hooks;
}

/** Installs (or reinstalls) our groups without touching other hooks. Idempotent. */
export function installHooks(settings: Settings, reporterPath: string): MergeResult {
  const hooks = stripOwn(hooksOf(settings), reporterPath);
  for (const [event, groups] of Object.entries(hookGroups(reporterPath))) {
    const existing = hooks[event];
    hooks[event] = Array.isArray(existing) ? [...existing, ...groups] : groups;
  }
  const next = { ...settings, hooks };
  return { settings: next, changed: JSON.stringify(next) !== JSON.stringify(settings) };
}

/** Removes only our groups (architecture.md 6, item 8). */
export function uninstallHooks(settings: Settings, reporterPath: string): MergeResult {
  if (settings.hooks === undefined) return { settings, changed: false };
  const hooks = stripOwn(hooksOf(settings), reporterPath);
  const next: Settings = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  return { settings: next, changed: JSON.stringify(next) !== JSON.stringify(settings) };
}

export type HooksStatus = 'none' | 'outdated' | 'current';

/**
 * `none`: no hook of ours. `current`: our groups are exactly those of
 * `hookGroups` (same events, matchers and options). `outdated`: there are hooks of ours but
 * they differ (an older version of the extension, another path or a mixed group).
 */
export function hooksStatus(settings: Settings, reporterPath: string): HooksStatus {
  if (!isObject(settings.hooks)) return 'none';
  const own: Record<string, Json[]> = {};
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) continue;
    const mine = groups.filter((g) => isObject(g) && Array.isArray(g.hooks) && g.hooks.some((h) => isOwnHook(h, reporterPath)));
    if (mine.length) own[event] = mine;
  }
  if (!Object.keys(own).length) return 'none';
  const expected = hookGroups(reporterPath);
  const sameEvents = Object.keys(own).length === Object.keys(expected).length;
  const same = sameEvents && Object.entries(expected).every(([e, g]) => JSON.stringify(own[e]) === JSON.stringify(g));
  return same ? 'current' : 'outdated';
}

/** Are all our groups there, pointing at this path? */
export function hooksInstalled(settings: Settings, reporterPath: string): boolean {
  if (!isObject(settings.hooks)) return false;
  const hooks = settings.hooks;
  return Object.keys(hookGroups(reporterPath)).every(
    (event) =>
      Array.isArray(hooks[event]) &&
      (hooks[event] as Json[]).some(
        (g) => isObject(g) && Array.isArray(g.hooks) && g.hooks.some((h) => isOwnHook(h, reporterPath)),
      ),
  );
}
