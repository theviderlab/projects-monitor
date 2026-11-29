// Notifications (architecture.md 7.6, 7.10). With a focused window, that window notifies,
// with a shared dedupe (D23) and without notifying the sessions that run in it (D31). If
// no window has been focused for FOCUS_GRACE_MS, a Windows toast is shown (D39);
// with toasts disabled, the alert stays pending until focus comes back. Priority
// projects play a sound on both channels (D40) and also notify when Claude
// finishes a turn (D41). The in-app alert is a compact `withProgress` with
// Go · Snooze · Dismiss links, which closes when it is no longer current or after
// NOTIFICATION_FOCUSED_MS with the window focused (D53).

import * as vscode from 'vscode';
import {
  AlertRequest,
  chooseChannel,
  isPriority,
  noWindowFocused,
  runAlert,
  TOAST_GROUP,
  toastXml,
  VSCODE_AUMID,
} from './core/alerts';
import { CatalogStore } from './core/catalogStore';
import { sessionDetail } from './core/format';
import {
  claimCandidates,
  claimNotification,
  DEFAULT_NOTIFY_ON,
  isFinishedTurn,
  NOTIFICATION_COMMANDS,
  NOTIFICATION_FOCUSED_MS,
  NotificationAction,
  notificationCandidates,
  notificationLinks,
  notificationText,
  notifyKey,
  notifyStates,
  releaseNotification,
  SnoozeStore,
  staleNotifications,
} from './core/notify';
import { MonitorPaths } from './core/paths';
import { processExists } from './core/processes';
import { SessionStore } from './core/store';
import { STATE_LABEL, S } from './core/strings';
import { SessionRecord, SessionView } from './core/types';
import { WindowRegistry } from './windowRegistry';

export interface NotifierDeps {
  store: SessionStore;
  catalog: CatalogStore;
  snoozes: SnoozeStore;
  paths: MonitorPaths;
  registry: WindowRegistry;
  actions: { focus(v: SessionView): Promise<void>; snooze(v: SessionView): Promise<void> };
  projectName(rec: SessionRecord): string;
  isThisWindow(rec: SessionRecord): boolean;
  /** The extension's `scripts/alert.ps1`. */
  alertScript: string;
  /** `vscode://<id>/focus?session=…` for the toast click. */
  focusUri(sessionId: string): string;
  /** `prioritySound` already expanded and checked; `null` for no sound. */
  prioritySound(): string | null;
}

/** An open in-app alert (D53). */
interface OpenNotice {
  key: string;
  view: SessionView;
  focusedMs: number;
  close(): void;
}

const TICK_MS = 1000;

export class Notifier implements vscode.Disposable {
  private readonly subs: { dispose(): void }[] = [];
  private evaluating: Promise<void> | null = null;
  private again = false;
  private graceTimer: NodeJS.Timeout | undefined;
  /** In-app alerts open in this window, by `session_id`. */
  private readonly open = new Map<string, OpenNotice>();
  private tick: NodeJS.Timeout | undefined;

  constructor(private readonly d: NotifierDeps) {
    this.subs.push(
      d.store.onDidChange(() => void this.evaluate()),
      d.catalog.onDidChangeFocus(() => void this.evaluate()),
      vscode.window.onDidChangeWindowState(() => void this.evaluate()),
      ...(Object.keys(NOTIFICATION_COMMANDS) as NotificationAction[]).map((a) =>
        vscode.commands.registerCommand(NOTIFICATION_COMMANDS[a], (id: unknown) => this.onLink(a, id)),
      ),
    );
  }

  /** Coalesces concurrent evaluations: each refresh triggers one. */
  evaluate(): Promise<void> {
    if (this.evaluating) {
      this.again = true;
      return this.evaluating;
    }
    this.evaluating = (async () => {
      try {
        do {
          this.again = false;
          await this.evaluateOnce();
        } while (this.again);
      } catch {
        // Retried on the next refresh.
      } finally {
        this.evaluating = null;
      }
    })();
    return this.evaluating;
  }

  private config(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration('projectsMonitor');
  }

  private async evaluateOnce(): Promise<void> {
    const cfg = this.config();
    const states = notifyStates(cfg.get<string[]>('notifyOn', DEFAULT_NOTIFY_ON));
    const onFinish = cfg.get<boolean>('priorityNotifyOnFinish', true);
    let candidates: SessionView[] | null = null;
    const loadCandidates = async (): Promise<SessionView[]> => {
      await this.d.snoozes.load();
      const now = Date.now();
      const finished = onFinish
        ? (v: SessionView) => isFinishedTurn(v, now) && this.isPriorityRecord(v.record)
        : undefined;
      return notificationCandidates(this.d.store.views, states, (id) => this.d.snoozes.isSnoozed(id), finished);
    };

    // Closes the open alerts that are no longer current, even if this window does not
    // have focus (D53).
    if (this.open.size) {
      candidates = await loadCandidates();
      const open = new Map([...this.open].map(([id, n]) => [id, n.key]));
      for (const id of staleNotifications(open, candidates)) this.close(id);
    }
    if (!states.size && !onFinish) return;

    const thisFocused = vscode.window.state.focused;
    let noneFocused = false;
    if (!thisFocused) {
      const r = noWindowFocused(
        this.d.catalog.registry.values(),
        { windowId: this.d.registry.windowId, focused: false, changedAtMs: this.d.registry.focusChangedAtMs },
        Date.now(),
        processExists,
      );
      noneFocused = r.none;
      if (r.waitMs > 0) this.scheduleAfterGrace(r.waitMs);
    }
    const channel = chooseChannel(thisFocused, noneFocused, cfg.get<boolean>('toast', true));
    if (channel === 'wait') return;

    candidates ??= await loadCandidates();
    if (!candidates.length) return;

    if (channel === 'notification') {
      const toShow = await claimCandidates(this.d.paths.notified, candidates, (v) => this.d.isThisWindow(v.record));
      for (const v of toShow) this.show(v);
      return;
    }
    // Toast: no window is focused, so D31 does not apply. Every unfocused window may
    // get here; the dedupe file decides which one notifies.
    for (const v of candidates) {
      const key = notifyKey(v);
      if (!(await claimNotification(this.d.paths.notified, v.record.sessionId, key))) continue;
      void this.toast(v).then(async (ok) => {
        if (ok) return;
        await releaseNotification(this.d.paths.notified, v.record.sessionId, key).catch(() => undefined);
      });
    }
  }

  /** Re-evaluates when the grace period without focus elapses (architecture.md 7.10). */
  private scheduleAfterGrace(waitMs: number): void {
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined;
      void this.evaluate();
    }, waitMs + 100);
  }

  private isPriorityRecord(rec: SessionRecord): boolean {
    const list = this.config().get<string[]>('priorityProjects', []);
    return isPriority(this.d.projectName(rec), Array.isArray(list) ? list : []);
  }

  private soundFor(rec: SessionRecord): string | null {
    return this.isPriorityRecord(rec) ? this.d.prioritySound() : null;
  }

  /** Only `idle` states that are turn ends arrive here (D41): labeled "Finished", not "Idle". */
  private text(v: SessionView): { project: string; state: string; detail: string | null } {
    let state: string = STATE_LABEL[v.state];
    if (v.state === 'idle') {
      state = S.finished;
      if (v.record.backgroundTasks > 0) state += ` (${S.background(v.record.backgroundTasks)})`;
    }
    return { project: this.d.projectName(v.record), state, detail: sessionDetail(v) };
  }

  private toast(v: SessionView): Promise<boolean> {
    const { project, state, detail } = this.text(v);
    const req: AlertRequest = {
      toast: {
        aumid: VSCODE_AUMID,
        xml: toastXml(project, detail ? `${state} — ${detail}` : state, this.d.focusUri(v.record.sessionId)),
        tag: v.record.sessionId.slice(0, 64),
        group: TOAST_GROUP,
      },
      sound: this.soundFor(v.record),
    };
    return runAlert(this.d.alertScript, req);
  }

  /**
   * Compact in-app alert (D53): `withProgress` without a bar (`increment: 100`) or buttons,
   * with Go · Snooze · Dismiss links. Stays open until `close` resolves its promise.
   */
  private show(v: SessionView): void {
    const { project, state, detail } = this.text(v);
    const sound = this.soundFor(v.record);
    if (sound) void runAlert(this.d.alertScript, { toast: null, sound });
    const id = v.record.sessionId;
    const links = notificationLinks(id, { go: S.go, snooze: S.snooze, dismiss: S.dismiss });
    const { title, message } = notificationText(project, links, detail ? `${state} — ${detail}` : state);
    void vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: false },
      (progress) =>
        new Promise<void>((resolve) => {
          // VS Code may call this function later: if another alert for the session was opened
          // in between, it is closed so it is not left orphaned.
          this.close(id);
          this.open.set(id, { key: notifyKey(v), view: v, focusedMs: 0, close: resolve });
          progress.report({ message, increment: 100 });
          this.startTick();
        }),
    );
  }

  private close(sessionId: string): void {
    const n = this.open.get(sessionId);
    if (!n) return;
    this.open.delete(sessionId);
    n.close();
    if (!this.open.size) this.stopTick();
  }

  /** Counts the focused time of each open alert and closes those that reach the limit. */
  private startTick(): void {
    if (this.tick) return;
    this.tick = setInterval(() => {
      if (!vscode.window.state.focused) return;
      for (const [id, n] of [...this.open]) {
        n.focusedMs += TICK_MS;
        if (n.focusedMs >= NOTIFICATION_FOCUSED_MS) this.close(id);
      }
    }, TICK_MS);
  }

  private stopTick(): void {
    if (this.tick) clearInterval(this.tick);
    this.tick = undefined;
  }

  /** Click on an alert link: Go and Snooze do the usual; all three close it. */
  private async onLink(action: NotificationAction, id: unknown): Promise<void> {
    if (typeof id !== 'string') return;
    const v = this.d.store.views.find((x) => x.record.sessionId === id) ?? this.open.get(id)?.view;
    this.close(id);
    if (!v) return;
    if (action === 'go') await this.d.actions.focus(v);
    else if (action === 'snooze') await this.d.actions.snooze(v);
  }

  dispose(): void {
    if (this.graceTimer) clearTimeout(this.graceTimer);
    for (const id of [...this.open.keys()]) this.close(id);
    this.stopTick();
    for (const s of this.subs) s.dispose();
  }
}
