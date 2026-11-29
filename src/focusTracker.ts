// This window's focus clock (D46): wires FocusClock to the VS Code API and
// persists the spans in time\focus\.

import * as fs from 'fs';
import * as vscode from 'vscode';
import {
  appendClosed,
  ClosedSpan,
  closedPath,
  FocusClock,
  openPath,
  recoverOpen,
  removeOpen,
  serializeClosed,
  writeOpen,
} from './core/focusClock';
import { HookActivity } from './core/hookActivity';
import { MonitorPaths } from './core/paths';
import { SessionStore } from './core/store';
import { SessionRecord } from './core/types';
import { currentWorkspace } from './windowRegistry';

export interface FocusTrackerOptions {
  paths: MonitorPaths;
  windowId: string;
  store: SessionStore;
  isThisWindow: (rec: SessionRecord) => boolean;
  enabled: () => boolean;
  idleMinutes: () => number;
}

const RENEW_MS = 60_000;

export class FocusTracker implements vscode.Disposable {
  private clock: FocusClock | null = null;
  private readonly hooks = new HookActivity();
  private readonly subs: vscode.Disposable[] = [];
  private timer: NodeJS.Timeout | undefined;
  /** Start of the span whose `.open.json` is written. */
  private writtenStart: number | null = null;
  private chain: Promise<void> = Promise.resolve();
  private readonly dir: string;

  constructor(private readonly opts: FocusTrackerOptions) {
    this.dir = opts.paths.timeFocus;
  }

  async start(): Promise<void> {
    // Remote windows (D38): the extension runs on the other machine; they do not publish focus.
    if (vscode.env.remoteName) return;
    // Whatever was left from a previous run of this window (crash) is closed at its last activity.
    await recoverOpen(this.dir, this.opts.windowId).catch(() => null);

    this.subs.push(
      vscode.window.onDidChangeWindowState((s) => this.signal((c, now) => c.windowState(s.focused, s.active, now))),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.signal((c, now) => c.workspaceChanged(now))),
      this.opts.store.onDidChange(() => {
        const t = this.hooks.update(this.opts.store.sessionRecords, this.opts.isThisWindow);
        if (t !== null) this.signal((c, now) => c.activity(Math.min(t, now)));
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('projectsMonitor.focusTracking')) this.applyEnabled();
        if (e.affectsConfiguration('projectsMonitor.focusIdleMinutes')) this.clock?.setIdleMs(this.idleMs());
      }),
    );
    this.hooks.update(this.opts.store.sessionRecords, this.opts.isThisWindow);
    this.timer = setInterval(() => this.renew(), RENEW_MS);
    this.applyEnabled();
  }

  private idleMs(): number {
    const m = this.opts.idleMinutes();
    return (Number.isFinite(m) && m >= 1 ? m : 10) * 60_000;
  }

  private applyEnabled(): void {
    if (this.opts.enabled() && !this.clock) {
      this.clock = new FocusClock(this.idleMs(), currentWorkspace);
      const s = vscode.window.state;
      this.signal((c, now) => c.windowState(s.focused, s.active, now));
    } else if (!this.opts.enabled() && this.clock) {
      this.signal((c, now) => c.stop(now));
      this.clock = null;
    }
  }

  /** Applies a signal to the clock and persists what changed, in order. */
  private signal(fn: (clock: FocusClock, nowMs: number) => ClosedSpan | null): void {
    const clock = this.clock;
    if (!clock) return;
    const closed = fn(clock, Date.now());
    const open = clock.open;
    const start = open?.startMs ?? null;
    const rewrite = open !== null && start !== this.writtenStart;
    const remove = open === null && this.writtenStart !== null;
    if (rewrite || remove) this.writtenStart = start;
    if (!closed && !rewrite && !remove) return;
    this.enqueue(async () => {
      if (closed) await appendClosed(this.dir, this.opts.windowId, closed);
      if (rewrite) await writeOpen(this.dir, this.opts.windowId, open!);
      else if (remove) await removeOpen(this.dir, this.opts.windowId);
    });
  }

  /** Every 60 s: inactivity cutoff and renewal of the `.open.json` (a crash loses at most 60 s). */
  private renew(): void {
    this.signal((c, now) => c.tick(now));
    const open = this.clock?.open;
    if (open) this.enqueue(() => writeOpen(this.dir, this.opts.windowId, open));
  }

  private enqueue(job: () => Promise<void>): void {
    this.chain = this.chain.then(job).catch(() => {
      // Without a write there is no span; not fatal. The next change tries again.
    });
  }

  /** Deactivation: closes the span synchronously (VS Code does not wait for promises here). */
  dispose(): void {
    for (const s of this.subs) s.dispose();
    if (this.timer) clearInterval(this.timer);
    const closed = this.clock?.stop(Date.now()) ?? null;
    this.clock = null;
    try {
      if (closed) {
        fs.mkdirSync(this.dir, { recursive: true });
        fs.appendFileSync(closedPath(this.dir, this.opts.windowId), serializeClosed(closed), 'utf8');
      }
      fs.rmSync(openPath(this.dir, this.opts.windowId), { force: true });
    } catch {
      // If it fails, the .open.json stays and is recovered at its lastActiveAt.
    }
  }
}
