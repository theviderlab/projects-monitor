// Manual time (D47): timer, entry and editing. Wires src/core/manualTime.ts
// to the VS Code API: commands, status bar item and the tree clock (D50).
//
// All windows read the same time\manual.json: a timer started in one shows up
// in the others (fs.watch and, as a fallback, a re-read every 15 s, which also advances the
// minute counter).

import * as fs from 'fs';
import * as vscode from 'vscode';
import {
  addEntry,
  editEntry,
  EntryPatch,
  entriesFor,
  emptyManual,
  formatElapsed,
  formatHoursMinutes,
  formatLocalClock,
  formatLocalDate,
  formatLocalDateTime,
  ManualData,
  ManualEntry,
  ManualFileError,
  mergeProjectNames,
  needsStopConfirm,
  orderProjectChoices,
  parseLocalTime,
  projectsWithEntries,
  readManual,
  runningEntries,
  runningFor,
  sameProject,
  SpanCheck,
  startTimer,
  stopTimerEntry,
  updateManual,
  validateSpan,
} from './core/manualTime';
import { FileLockBusyError } from './core/fileLock';
import { MonitorPaths } from './core/paths';
import { S } from './core/strings';
import { Tooltip } from './tooltip';

const TICK_MS = 15_000;
const CONTEXT_KEY = 'projectsMonitor.timerRunning';

export interface ManualTimeOptions {
  paths: MonitorPaths;
  /** Projects to choose from: catalog and visible loose folders (architecture.md 10.3). */
  projectNames: () => string[];
  /** This window's project (architecture.md 10.3): goes first in the QuickPicks. */
  currentProject: () => string | null;
  /** No projects to choose from (e.g. no catalog): the caller offers to configure it. */
  onNoProjects: () => void;
}

interface TimeAsk {
  title: string;
  prompt: string;
  value?: string;
  /** Day an `HH:mm` without `ref` refers to. */
  baseMs: number;
  /** Start of the span, when asking for an end (see `parseLocalTime`). */
  ref: number | null;
  check: (ms: number, nowMs: number) => { result: SpanCheck; durationMs?: number };
}

const SPAN_ERROR: Readonly<Record<NonNullable<SpanCheck['error']>, () => string>> = {
  startFuture: () => S.timeInFuture,
  endFuture: () => S.timeInFuture,
  endBeforeStart: () => S.endBeforeStart,
};

export class ManualTime implements vscode.Disposable {
  private data: ManualData = emptyManual();
  private readonly emitter = new vscode.EventEmitter<void>();
  /** The running timer or its minute counter changed. */
  readonly onDidChange = this.emitter.event;
  private readonly item: vscode.StatusBarItem;
  private watcher: fs.FSWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;
  private debounce: NodeJS.Timeout | undefined;
  private signature = '';
  private reportedUnreadable = false;

  constructor(private readonly opts: ManualTimeOptions) {
    this.item = vscode.window.createStatusBarItem('projectsMonitor.timer', vscode.StatusBarAlignment.Left, 99);
    this.item.name = S.timerStatusName;
    this.item.command = 'projectsMonitor.stopTimer';
  }

  async start(): Promise<void> {
    await this.reload();
    try {
      await fs.promises.mkdir(this.opts.paths.time, { recursive: true });
      this.watcher = fs.watch(this.opts.paths.time, (_event, name) => {
        if (name && name.toString().toLowerCase() !== 'manual.json') return;
        if (this.debounce) clearTimeout(this.debounce);
        this.debounce = setTimeout(() => void this.reload(), 100);
      });
      this.watcher.on('error', () => undefined);
    } catch {
      // Without a watcher, the periodic re-read is enough.
    }
    this.timer = setInterval(() => void this.reload(), TICK_MS);
  }

  /** The running timers (one per project, D47), as of the last read. */
  get running(): ManualEntry[] {
    return runningEntries(this.data);
  }

  /** A project's running timer, as of the last read. */
  runningFor(project: string): ManualEntry | null {
    return runningFor(this.data, project);
  }

  private async reload(): Promise<void> {
    try {
      this.apply(await readManual(this.opts.paths.timeManual));
      this.reportedUnreadable = false;
    } catch (err) {
      // Warned once; the next write attempt warns again.
      if (!this.reportedUnreadable) this.reportError(err);
      this.reportedUnreadable = true;
    }
  }

  private apply(data: ManualData): void {
    this.data = data;
    const running = this.running;
    const now = Date.now();
    const sig = running
      .map((r) => `${r.id}|${r.start}|${r.project}|${r.note ?? ''}|${formatElapsed(now - Date.parse(r.start))}`)
      .join('\n');
    if (sig === this.signature) return;
    this.signature = sig;
    void vscode.commands.executeCommand('setContext', CONTEXT_KEY, running.length > 0);
    if (!running.length) {
      this.item.hide();
    } else if (running.length === 1) {
      const r = running[0];
      const startMs = Date.parse(r.start);
      this.item.text = `$(watch) ${r.project} ${formatElapsed(now - startMs)}`;
      const tip = new Tooltip().heading('watch', S.timerTooltip(r.project)).rule();
      tip.field(S.timerStarted, formatLocalDateTime(startMs));
      tip.field(S.timerNote, r.note);
      tip.note(S.clickToStop);
      this.item.tooltip = tip.md;
      this.item.show();
    } else {
      // Several at once (D47): the bar shows how many; the detail goes in the tooltip.
      this.item.text = `$(watch) ${S.timersRunning(running.length)}`;
      const tip = new Tooltip().heading('watch', S.timersRunning(running.length)).rule();
      for (const r of running) {
        const startMs = Date.parse(r.start);
        tip.field(r.project, `${formatElapsed(now - startMs)} · ${S.timerStarted.toLowerCase()} ${formatLocalDateTime(startMs)}`);
      }
      tip.note(S.clickToChooseStop);
      this.item.tooltip = tip.md;
      this.item.show();
    }
    this.emitter.fire();
  }

  private reportError(err: unknown): void {
    const file = this.opts.paths.timeManual;
    if (err instanceof FileLockBusyError) {
      void vscode.window.showWarningMessage(S.manualBusy);
    } else if (err instanceof ManualFileError) {
      const text = err.reason === 'version' ? S.manualNewerVersion(file) : S.manualUnreadable(file);
      void Promise.resolve(vscode.window.showErrorMessage(text, S.openFile)).then((choice) => {
        if (choice === S.openFile) void vscode.window.showTextDocument(vscode.Uri.file(file));
      });
    } else {
      void vscode.window.showErrorMessage(S.manualWriteFailed((err as Error)?.message ?? String(err)));
    }
  }

  /** Lock → re-read → change → write. `undefined` if it failed (already reported). */
  private async update<T>(mutate: (m: ManualData) => { result: T; write: boolean }): Promise<T | undefined> {
    try {
      const { data, result } = await updateManual(this.opts.paths.timeManual, this.opts.paths.timeManualLock, mutate);
      this.reportedUnreadable = false;
      this.apply(data);
      return result;
    } catch (err) {
      this.reportError(err);
      return undefined;
    }
  }

  // --- Commands ------------------------------------------------------------------------

  async startTimer(project?: string): Promise<void> {
    await this.reload();
    const name = project ?? (await this.pickProject(S.startTimerTitle, this.allProjects()));
    if (!name) return;
    // Other projects' timers keep running (D47: several at once).
    const cur = this.runningFor(name);
    if (cur) {
      void vscode.window.showInformationMessage(S.timerAlreadyRunning(cur.project));
      return;
    }
    const started = await this.update((m) => {
      const s = startTimer(m, name, Date.now());
      return { result: s, write: s !== null };
    });
    // Another window started it between the read and the lock.
    if (started === null) void vscode.window.showInformationMessage(S.timerAlreadyRunning(name));
  }

  /** From a tree node, that project's timer; otherwise, the only one or a chosen one. */
  async stopTimer(project?: string): Promise<void> {
    await this.reload();
    const candidates = project ? this.running.filter((e) => sameProject(e.project, project)) : this.running;
    if (!candidates.length) {
      void vscode.window.showInformationMessage(project ? S.noTimerRunningFor(project) : S.noTimerRunning);
      return;
    }
    const cur = candidates.length === 1 ? candidates[0] : await this.pickRunning(candidates);
    if (!cur) return;
    const endMs = await this.chooseStopEnd(cur);
    if (endMs === undefined) return;
    const stopped = await this.update((m) => {
      const s = stopTimerEntry(m, cur.id, Date.now(), endMs);
      return { result: s, write: s !== null };
    });
    if (stopped === null) void vscode.window.showInformationMessage(S.timerAlreadyStopped(cur.project));
    else if (stopped) this.announceStop(stopped.entry, stopped.outcome);
  }

  private async pickRunning(entries: ManualEntry[]): Promise<ManualEntry | undefined> {
    const now = Date.now();
    const ordered = orderProjectChoices(entries, (e) => e.project, this.opts.currentProject(), () => false);
    const picked = await vscode.window.showQuickPick(
      ordered.map((e) => ({
        label: `$(debug-stop) ${e.project}`,
        description: `⏱ ${formatElapsed(now - Date.parse(e.start))}`,
        detail: `${S.timerStarted} ${formatLocalDateTime(Date.parse(e.start))}${e.note ? ` · ${e.note}` : ''}`,
        entry: e,
      })),
      { title: S.stopTimerTitle, placeHolder: S.pickTimerToStop },
    );
    return picked?.entry;
  }

  async addTimeEntry(project?: string): Promise<void> {
    await this.reload();
    const name = project ?? (await this.pickProject(S.addEntryTitle, this.allProjects()));
    if (!name) return;
    const title = S.addEntryFor(name);
    const startMs = await this.askTime({
      title,
      prompt: S.startPrompt,
      baseMs: Date.now(),
      ref: null,
      check: (ms, now) => ({ result: ms > now ? { error: 'startFuture' } : {} }),
    });
    if (startMs === undefined) return;
    const endMs = await this.askTime({
      title,
      prompt: S.endPrompt(formatLocalDateTime(startMs)),
      baseMs: Date.now(),
      ref: startMs,
      check: (ms, now) => ({ result: validateSpan(startMs, ms, now), durationMs: ms - startMs }),
    });
    if (endMs === undefined) return;
    const note = await vscode.window.showInputBox({
      title,
      prompt: S.notePrompt,
      placeHolder: S.notePlaceholder,
      ignoreFocusOut: true,
    });
    if (note === undefined) return;
    const added = await this.update((m) => ({
      result: addEntry(m, { project: name, startMs, endMs, note }, Date.now()),
      write: true,
    }));
    if (added) vscode.window.setStatusBarMessage(S.entryAdded(name, formatHoursMinutes(endMs - startMs)), 5000);
  }

  async editTimeEntries(project?: string): Promise<void> {
    await this.reload();
    const withEntries = projectsWithEntries(this.data);
    if (!withEntries.length) {
      void vscode.window.showInformationMessage(S.noManualEntries);
      return;
    }
    const name = project ?? (await this.pickProject(S.editEntriesTitle, withEntries));
    if (!name) return;
    const entries = entriesFor(this.data, name);
    if (!entries.length) {
      void vscode.window.showInformationMessage(S.noManualEntriesFor(name));
      return;
    }
    const now = Date.now();
    const picked = await vscode.window.showQuickPick(
      entries.map((e) => ({ ...entryItem(e, now), entry: e })),
      { title: S.editEntriesFor(name), placeHolder: S.pickEntry, matchOnDetail: true },
    );
    if (picked) await this.editEntry(picked.entry);
  }

  private async editEntry(e: ManualEntry): Promise<void> {
    const startMs = Date.parse(e.start);
    const endMs = e.end === null ? null : Date.parse(e.end);
    type Action = vscode.QuickPickItem & { action: EntryPatch['kind'] };
    const actions: Action[] = [
      { label: `$(debug-start) ${S.editStart}`, description: formatLocalDateTime(startMs), action: 'start' },
    ];
    // The running timer has no end: it is stopped, not edited.
    if (endMs !== null) {
      actions.push({ label: `$(debug-stop) ${S.editEnd}`, description: formatLocalDateTime(endMs), action: 'end' });
    }
    actions.push(
      { label: `$(note) ${S.editNote}`, description: e.note ?? '', action: 'note' },
      { label: `$(folder) ${S.changeProject}`, description: e.project, action: 'project' },
      { label: `$(trash) ${S.deleteEntry}`, action: 'delete' },
    );
    const item = entryItem(e, Date.now());
    const picked = await vscode.window.showQuickPick(actions, { title: `${e.project} · ${item.label}` });
    if (!picked) return;

    let patch: EntryPatch | undefined;
    switch (picked.action) {
      case 'start': {
        const ms = await this.askTime({
          title: S.editStart,
          prompt: S.startPrompt,
          value: formatLocalDateTime(startMs),
          baseMs: startMs,
          ref: null,
          check: (v, now) => ({ result: validateSpan(v, endMs, now), durationMs: (endMs ?? now) - v }),
        });
        if (ms !== undefined) patch = { kind: 'start', ms };
        break;
      }
      case 'end': {
        const ms = await this.askTime({
          title: S.editEnd,
          prompt: S.endPrompt(formatLocalDateTime(startMs)),
          value: formatLocalDateTime(endMs!),
          baseMs: Date.now(),
          ref: startMs,
          check: (v, now) => ({ result: validateSpan(startMs, v, now), durationMs: v - startMs }),
        });
        if (ms !== undefined) patch = { kind: 'end', ms };
        break;
      }
      case 'note': {
        const note = await vscode.window.showInputBox({
          title: S.editNote,
          prompt: S.notePrompt,
          value: e.note ?? '',
          ignoreFocusOut: true,
        });
        if (note !== undefined) patch = { kind: 'note', note };
        break;
      }
      case 'project': {
        const next = await this.pickProject(S.changeProject, this.allProjects());
        if (next && !sameProject(next, e.project)) patch = { kind: 'project', project: next };
        break;
      }
      case 'delete': {
        const ok = await vscode.window.showWarningMessage(
          S.deleteEntryConfirm(e.project, `${item.label} (${item.description})`),
          { modal: true },
          S.deleteEntry,
        );
        if (ok === S.deleteEntry) patch = { kind: 'delete' };
        break;
      }
    }
    if (!patch) return;
    const p = patch;
    const outcome = await this.update((m) => {
      const o = editEntry(m, e.id, p, Date.now());
      return { result: o, write: o === 'ok' };
    });
    if (outcome === 'missing') void vscode.window.showWarningMessage(S.entryGone);
    else if (outcome === 'invalid') void vscode.window.showWarningMessage(S.entryChanged);
  }

  // --- Helpers -------------------------------------------------------------------------

  private allProjects(): string[] {
    return mergeProjectNames(this.opts.projectNames(), projectsWithEntries(this.data));
  }

  private async pickProject(title: string, names: string[]): Promise<string | undefined> {
    if (!names.length) {
      this.opts.onNoProjects();
      return undefined;
    }
    const now = Date.now();
    const current = this.opts.currentProject();
    const items = orderProjectChoices(names, (n) => n, current, (n) => this.runningFor(n) !== null).map((name) => {
      const r = this.runningFor(name);
      const parts = [
        current && sameProject(name, current) ? S.thisWindow : null,
        r ? `⏱ ${formatElapsed(now - Date.parse(r.start))}` : null,
      ].filter(Boolean);
      return { label: name, description: parts.length ? parts.join(' · ') : undefined };
    });
    const picked = await vscode.window.showQuickPick(items, { title, placeHolder: S.pickTimeProject });
    return picked?.label;
  }

  /**
   * End time to stop a timer. If it has been running for more than 4 h or crossed midnight,
   * offers **Stop now** or **Stop at…** (architecture.md 10.5). `undefined` if cancelled.
   */
  private async chooseStopEnd(e: ManualEntry): Promise<number | undefined> {
    const startMs = Date.parse(e.start);
    const now = Date.now();
    if (!needsStopConfirm(startMs, now)) return now;
    const picked = await vscode.window.showQuickPick(
      [
        { label: `$(debug-stop) ${S.stopNow(formatHoursMinutes(now - startMs))}`, at: false },
        { label: `$(clock) ${S.stopAt}`, description: S.stopAtHint, at: true },
      ],
      { title: S.stopTitle(e.project, formatLocalDateTime(startMs)), placeHolder: S.stopPlaceholder },
    );
    if (!picked) return undefined;
    if (!picked.at) return Date.now();
    return this.askTime({
      title: S.stopTitle(e.project, formatLocalDateTime(startMs)),
      prompt: S.endPrompt(formatLocalDateTime(startMs)),
      baseMs: Date.now(),
      ref: startMs,
      check: (ms, nowMs) => ({ result: validateSpan(startMs, ms, nowMs), durationMs: ms - startMs }),
    });
  }

  /** Asks for a local time; validates while typing and shows which date it resolved to. */
  private async askTime(ask: TimeAsk): Promise<number | undefined> {
    const parse = (text: string) => parseLocalTime(text, ask.baseMs, ask.ref);
    const text = await vscode.window.showInputBox({
      title: ask.title,
      prompt: ask.prompt,
      value: ask.value,
      placeHolder: S.timeFormatHint,
      ignoreFocusOut: true,
      validateInput: (t) => {
        if (!t.trim()) return S.timeFormatHint;
        const ms = parse(t);
        if (ms === null) return S.invalidTime;
        const { result, durationMs } = ask.check(ms, Date.now());
        if (result.error) return { message: SPAN_ERROR[result.error](), severity: vscode.InputBoxValidationSeverity.Error };
        const resolved = formatLocalDateTime(ms);
        if (result.warning === 'long') {
          return {
            message: S.longEntryWarning(resolved, formatHoursMinutes(durationMs ?? 0)),
            severity: vscode.InputBoxValidationSeverity.Warning,
          };
        }
        const message = durationMs !== undefined ? `${resolved} · ${formatHoursMinutes(durationMs)}` : resolved;
        return { message, severity: vscode.InputBoxValidationSeverity.Info };
      },
    });
    if (text === undefined) return undefined;
    const ms = parse(text);
    if (ms === null || ask.check(ms, Date.now()).result.error) return undefined;
    return ms;
  }

  private announceStop(e: ManualEntry, outcome: 'stopped' | 'discarded'): void {
    if (outcome === 'discarded') {
      vscode.window.setStatusBarMessage(S.timerDiscarded(e.project), 5000);
      return;
    }
    const ms = Date.parse(e.end ?? new Date().toISOString()) - Date.parse(e.start);
    vscode.window.setStatusBarMessage(S.timerStopped(e.project, formatHoursMinutes(ms)), 5000);
  }

  dispose(): void {
    this.watcher?.close();
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.item.dispose();
    this.emitter.dispose();
  }
}

/** Row of the entries QuickPick: date and times, duration and note. */
function entryItem(e: ManualEntry, nowMs: number): { label: string; description: string; detail?: string } {
  const startMs = Date.parse(e.start);
  const date = formatLocalDate(startMs);
  if (e.end === null) {
    return {
      label: `${date} · ${formatLocalClock(startMs)}–…`,
      description: `⏱ ${formatElapsed(nowMs - startMs)}`,
      detail: e.note ?? undefined,
    };
  }
  const endMs = Date.parse(e.end);
  const endDate = formatLocalDate(endMs);
  const end = endDate === date ? formatLocalClock(endMs) : `${endDate} ${formatLocalClock(endMs)}`;
  return {
    label: `${date} · ${formatLocalClock(startMs)}–${end}`,
    description: formatElapsed(endMs - startMs),
    detail: e.note ?? undefined,
  };
}
