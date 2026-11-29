// What to notify, dedupe shared across windows (D23) and shared snooze (architecture.md 7.6).

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomic } from './atomic';
import { DisplayState, SessionView } from './types';

/** `projectsMonitor.notifyOn` values → state. */
export const NOTIFY_ON_STATE: Readonly<Record<string, DisplayState>> = {
  needsPermission: 'needs_permission',
  needsAnswer: 'needs_answer',
  error: 'error',
};

export const DEFAULT_NOTIFY_ON = ['needsPermission', 'needsAnswer', 'error'];

export function notifyStates(notifyOn: readonly string[]): Set<DisplayState> {
  return new Set(notifyOn.map((k) => NOTIFY_ON_STATE[k]).filter((s): s is DisplayState => !!s));
}

/** Key of a block: changes with each new reported state. */
export function notifyKey(v: SessionView): string {
  return createHash('sha256').update(`${v.record.state}@${v.record.updatedAt}`).digest('hex').slice(0, 16);
}

/** A turn end is notified only if the `Stop` is recent: avoids the burst when VS Code opens (D41). */
export const FINISHED_MAX_AGE_MS = 10 * 60_000;

/**
 * Did the session just finish a turn? Only `idle` from `Stop`, with no derived state:
 * `SessionStart`, `/compact`, `idle_prompt` and an interruption seen in the
 * transcript do not count (D41).
 */
export function isFinishedTurn(v: SessionView, nowMs: number): boolean {
  return (
    v.derived === null &&
    v.state === 'idle' &&
    v.record.reason === 'stop' &&
    nowMs - v.record.updatedAtMs <= FINISHED_MAX_AGE_MS
  );
}

/**
 * Sessions that should be notified (ignoring the dedupe): those in a `notifyOn` state and,
 * if `finished` is passed, those that predicate accepts (turn end of a priority project, D41).
 */
export function notificationCandidates(
  views: readonly SessionView[],
  states: ReadonlySet<DisplayState>,
  isSnoozed: (sessionId: string) => boolean,
  finished?: (v: SessionView) => boolean,
): SessionView[] {
  return views.filter(
    (v) => (states.has(v.state) || (finished?.(v) ?? false)) && !isSnoozed(v.record.sessionId),
  );
}

/**
 * Claims the alert for a block: creates `<dir>\<sessionId>.<key>` with `wx`. Returns
 * `false` if another window (or this one) already notified it. Then deletes the previous keys
 * of the same session.
 */
export async function claimNotification(dir: string, sessionId: string, key: string): Promise<boolean> {
  await fs.promises.mkdir(dir, { recursive: true });
  const name = `${sessionId}.${key}`;
  try {
    await fs.promises.writeFile(path.join(dir, name), '', { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  try {
    const prefix = `${sessionId}.`;
    for (const f of await fs.promises.readdir(dir)) {
      if (f.startsWith(prefix) && f !== name) await fs.promises.rm(path.join(dir, f), { force: true });
    }
  } catch {
    // The cleanup is cosmetic.
  }
  return true;
}

/**
 * Gives back a claimed alert that could not be shown (failed toast, architecture.md 7.10): it stays
 * pending for the next window that evaluates it.
 */
export async function releaseNotification(dir: string, sessionId: string, key: string): Promise<void> {
  await fs.promises.rm(path.join(dir, `${sessionId}.${key}`), { force: true });
}

/**
 * Walks the candidates in the focused window (architecture.md 7.6). Each block is claimed only
 * once (D23); if the session runs in this same window, it is claimed without notifying: the user
 * already has it in front of them, and claiming it keeps another window from notifying it later (D31).
 * Returns the views to show.
 */
export async function claimCandidates(
  dir: string,
  candidates: readonly SessionView[],
  isThisWindow: (v: SessionView) => boolean,
): Promise<SessionView[]> {
  const show: SessionView[] = [];
  for (const v of candidates) {
    if (!(await claimNotification(dir, v.record.sessionId, notifyKey(v)))) continue;
    if (!isThisWindow(v)) show.push(v);
  }
  return show;
}

/** An in-app alert closes on its own after this time with the window focused (D53). */
export const NOTIFICATION_FOCUSED_MS = 10_000;

/** Internal commands for the alert links (D53); not listed in `contributes`. */
export const NOTIFICATION_COMMANDS = {
  go: 'projectsMonitor.notificationGo',
  snooze: 'projectsMonitor.notificationSnooze',
  dismiss: 'projectsMonitor.notificationDismiss',
} as const;

export type NotificationAction = keyof typeof NOTIFICATION_COMMANDS;

/** `command:` links of the alert, with the `session_id` as argument: `[Go](command:…) · …`. */
export function notificationLinks(sessionId: string, labels: Record<NotificationAction, string>): string {
  const arg = encodeURIComponent(JSON.stringify([sessionId]));
  return (Object.keys(NOTIFICATION_COMMANDS) as NotificationAction[])
    .map((a) => `[${neutralizeLinks(labels[a])}](command:${NOTIFICATION_COMMANDS[a]}?${arg})`)
    .join(' · ');
}

/**
 * Title and message of the alert (D53). VS Code shows them as `title: message` and, with the
 * card collapsed, cuts off the end: the project and the links go first, then the
 * state and the detail, which may be hidden without hiding the actions.
 */
export function notificationText(project: string, links: string, rest: string): { title: string; message: string } {
  return { title: neutralizeLinks(project), message: `${links} — ${neutralizeLinks(rest)}` };
}

/**
 * VS Code notifications turn `[text](command:…)` into an executable link. The alert text
 * carries session content (message, last reply): the `](` pattern is broken
 * so it never forms a link.
 */
export function neutralizeLinks(text: string): string {
  return text.replace(/\]\(/g, '] (');
}

/**
 * Open alerts that are no longer current (D53): their session left the candidates or its
 * block changed (another `notifyKey`). `open` is `session_id` → key of the shown alert.
 */
export function staleNotifications(open: ReadonlyMap<string, string>, candidates: readonly SessionView[]): string[] {
  const current = new Map(candidates.map((v) => [v.record.sessionId, notifyKey(v)]));
  return [...open].filter(([id, key]) => current.get(id) !== key).map(([id]) => id);
}

/** Shared snooze: `state\snoozed\<sessionId>` with the expiry time (ISO). */
export class SnoozeStore {
  private until = new Map<string, number>();

  constructor(private readonly dir: string, private readonly now: () => number = Date.now) {}

  /** Re-reads the directory; deletes the expired ones. */
  async load(): Promise<void> {
    const next = new Map<string, number>();
    let names: string[] = [];
    try {
      names = await fs.promises.readdir(this.dir);
    } catch {
      // No directory, no snoozes.
    }
    for (const name of names) {
      if (name.endsWith('.tmp')) continue;
      const file = path.join(this.dir, name);
      try {
        const t = Date.parse((await fs.promises.readFile(file, 'utf8')).trim());
        if (Number.isNaN(t) || t <= this.now()) await fs.promises.rm(file, { force: true });
        else next.set(name, t);
      } catch {
        // Unreadable or deleted in between.
      }
    }
    this.until = next;
  }

  isSnoozed(sessionId: string): boolean {
    const t = this.until.get(sessionId);
    return t !== undefined && t > this.now();
  }

  snoozedUntil(sessionId: string): number | null {
    return this.isSnoozed(sessionId) ? this.until.get(sessionId)! : null;
  }

  async snooze(sessionId: string, minutes: number): Promise<void> {
    const t = this.now() + Math.max(1, minutes) * 60_000;
    await writeFileAtomic(path.join(this.dir, sessionId), new Date(t).toISOString());
    this.until.set(sessionId, t);
  }

  async unsnooze(sessionId: string): Promise<void> {
    await fs.promises.rm(path.join(this.dir, sessionId), { force: true });
    this.until.delete(sessionId);
  }
}
