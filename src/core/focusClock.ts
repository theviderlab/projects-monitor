// Focus clock (D46): pure logic and the files in time\focus\.
//
// A span opens when the window has focus and there is activity, and closes when it loses
// focus, on deactivation, on a workspace change or after `idleMs` without activity. If it
// closes because of inactivity, it ends at the last activity, not when the timeout expires.

import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomic } from './atomic';

/** `window.state.active` turns `false` about 45 s after the last input (spike S16). */
export const ACTIVE_LAG_MS = 45_000;

export interface WorkspaceRef {
  workspaceFile: string | null;
  folders: string[];
}

export interface OpenSpan extends WorkspaceRef {
  startMs: number;
  lastActiveMs: number;
}

export interface ClosedSpan extends WorkspaceRef {
  startMs: number;
  endMs: number;
}

/**
 * Clock state machine. It knows nothing about files or timers: it receives signals with their
 * time and returns the spans that close.
 */
export class FocusClock {
  private focused = false;
  private active = false;
  private lastActiveMs = 0;
  private _open: OpenSpan | null = null;

  constructor(
    private idleMs: number,
    private workspace: () => WorkspaceRef,
  ) {}

  get open(): OpenSpan | null {
    return this._open ? { ...this._open, folders: [...this._open.folders] } : null;
  }

  setIdleMs(ms: number): void {
    this.idleMs = ms;
  }

  /** `onDidChangeWindowState` (and the initial state). */
  windowState(focused: boolean, active: boolean, nowMs: number): ClosedSpan | null {
    let closed: ClosedSpan | null = null;
    if (this.active && !active) this.touch(Math.max(this.lastActiveMs, nowMs - ACTIVE_LAG_MS));
    if (active) this.touch(nowMs);
    this.active = active;
    if (this.focused && !focused) closed = this.close(nowMs);
    this.focused = focused;
    // Coming back to the window is not enough: the first input is needed (active: true).
    if (focused && active && !this._open) this.openAt(nowMs);
    return closed;
  }

  /** Hook event from a session of this window: covers the Claude panel (spike S16). */
  activity(nowMs: number): ClosedSpan | null {
    const closed = this.expire(nowMs);
    this.touch(nowMs);
    if (this.focused && !this._open) this.openAt(nowMs);
    return closed;
  }

  /** Periodic tick: renews activity while `active` and cuts off on inactivity. */
  tick(nowMs: number): ClosedSpan | null {
    if (this.active) this.touch(nowMs);
    const closed = this.expire(nowMs);
    if (this.focused && this.active && !this._open) this.openAt(nowMs);
    return closed;
  }

  /** Deactivation, workspace change or `focusTracking: false`. */
  stop(nowMs: number): ClosedSpan | null {
    return this.close(nowMs);
  }

  /** Workspace change: closes the span and, if there is still focus and activity, opens another. */
  workspaceChanged(nowMs: number): ClosedSpan | null {
    const closed = this.close(nowMs);
    if (this.focused && this.active) this.openAt(nowMs);
    return closed;
  }

  private touch(ms: number): void {
    if (ms > this.lastActiveMs) this.lastActiveMs = ms;
    if (this._open && ms > this._open.lastActiveMs) this._open.lastActiveMs = ms;
  }

  private openAt(nowMs: number): void {
    const ws = this.workspace();
    this._open = { startMs: nowMs, lastActiveMs: nowMs, workspaceFile: ws.workspaceFile, folders: [...ws.folders] };
  }

  private expire(nowMs: number): ClosedSpan | null {
    if (!this._open || this.active || nowMs - this._open.lastActiveMs < this.idleMs) return null;
    return this.close(nowMs);
  }

  /** Closes at *now*, or at the last activity if the inactivity limit was already reached. */
  private close(nowMs: number): ClosedSpan | null {
    const o = this._open;
    if (!o) return null;
    this._open = null;
    const idle = !this.active && nowMs - o.lastActiveMs >= this.idleMs;
    const endMs = idle ? o.lastActiveMs : nowMs;
    if (endMs <= o.startMs) return null;
    return { startMs: o.startMs, endMs, workspaceFile: o.workspaceFile, folders: o.folders };
  }
}

// --- Files ------------------------------------------------------------------------------

export function closedPath(dir: string, windowId: string): string {
  return path.join(dir, `${windowId}.jsonl`);
}

export function openPath(dir: string, windowId: string): string {
  return path.join(dir, `${windowId}.open.json`);
}

export function serializeClosed(s: ClosedSpan): string {
  return (
    JSON.stringify({
      v: 1,
      start: new Date(s.startMs).toISOString(),
      end: new Date(s.endMs).toISOString(),
      workspaceFile: s.workspaceFile,
      folders: s.folders,
    }) + '\n'
  );
}

export function serializeOpen(s: OpenSpan): string {
  return JSON.stringify(
    {
      start: new Date(s.startMs).toISOString(),
      lastActiveAt: new Date(s.lastActiveMs).toISOString(),
      workspaceFile: s.workspaceFile,
      folders: s.folders,
    },
    null,
    2,
  );
}

export function parseOpen(text: string): OpenSpan | null {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object') return null;
  const startMs = typeof o.start === 'string' ? Date.parse(o.start) : NaN;
  const lastActiveMs = typeof o.lastActiveAt === 'string' ? Date.parse(o.lastActiveAt) : NaN;
  if (Number.isNaN(startMs) || Number.isNaN(lastActiveMs)) return null;
  return {
    startMs,
    lastActiveMs: Math.max(startMs, lastActiveMs),
    workspaceFile: typeof o.workspaceFile === 'string' && o.workspaceFile ? o.workspaceFile : null,
    folders: Array.isArray(o.folders) ? o.folders.filter((f): f is string => typeof f === 'string') : [],
  };
}

export async function appendClosed(dir: string, windowId: string, span: ClosedSpan): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.appendFile(closedPath(dir, windowId), serializeClosed(span), 'utf8');
}

export async function writeOpen(dir: string, windowId: string, span: OpenSpan): Promise<void> {
  await writeFileAtomic(openPath(dir, windowId), serializeOpen(span));
}

export async function removeOpen(dir: string, windowId: string): Promise<void> {
  await fs.promises.rm(openPath(dir, windowId), { force: true });
}

/**
 * Closes an `.open.json` left by a window that no longer renews it (crash, or the window
 * itself on activation): the span ends at its `lastActiveAt`. Returns the closed span,
 * or `null` if there was no file or it was unreadable (retention deletes it anyway, D49).
 */
export async function recoverOpen(dir: string, windowId: string): Promise<ClosedSpan | null> {
  let text: string;
  try {
    text = await fs.promises.readFile(openPath(dir, windowId), 'utf8');
  } catch {
    return null;
  }
  const open = parseOpen(text);
  if (!open) return null;
  const span: ClosedSpan | null =
    open.lastActiveMs > open.startMs
      ? { startMs: open.startMs, endMs: open.lastActiveMs, workspaceFile: open.workspaceFile, folders: open.folders }
      : null;
  if (span) await appendClosed(dir, windowId, span);
  await removeOpen(dir, windowId);
  return span;
}

/** An `.open.json` is renewed every 60 s: older than this, its window no longer looks after it. */
export const OPEN_STALE_MS = 3 * 60_000;

/**
 * The leader closes the `.open.json` files of windows that are not alive and were not renewed
 * within `OPEN_STALE_MS`. It never touches its own window's file. Returns how many it closed.
 */
export async function recoverAbandoned(
  dir: string,
  isAlive: (windowId: string) => boolean,
  ownWindowId: string,
  nowMs: number,
): Promise<number> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return 0;
  }
  let n = 0;
  for (const name of names) {
    if (!name.endsWith('.open.json')) continue;
    const windowId = name.slice(0, -'.open.json'.length);
    if (windowId === ownWindowId || isAlive(windowId)) continue;
    try {
      const st = await fs.promises.stat(path.join(dir, name));
      if (nowMs - st.mtimeMs < OPEN_STALE_MS) continue;
      if (await recoverOpen(dir, windowId)) n++;
    } catch {
      // Retried on the next cycle.
    }
  }
  return n;
}
