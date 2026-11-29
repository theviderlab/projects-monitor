// In-memory state of all sessions and its refresh (architecture.md 7.4).
// No `vscode`: the extension subscribes with onDidChange.

import * as fs from 'fs';
import { readAnsweredMarks, writeAnsweredMark } from './answered';
import { deriveView } from './derive';
import { parseLiveness } from './liveness';
import { MonitorPaths } from './paths';
import { readFileWithRetry, readSessionsDir } from './sessions';
import { InterruptDetector, INTERRUPTIBLE, isTranscriptPath } from './transcript';
import { LivenessSnapshot, SessionRecord, SessionView } from './types';

export interface StoreOptions {
  paths: MonitorPaths;
  staleMinutes: () => number;
  pollIntervalMs: () => number;
  /** Called once if `fs.watch` fails and it falls back to polling. */
  onWatchError?: (err: Error) => void;
  debounceMs?: number;
  tickMs?: number;
  now?: () => number;
  detector?: InterruptDetector;
  /** `focusLostAt` of each registry window (D52). Call `recompute()` when it changes. */
  focusLostAtMs?: () => ReadonlyMap<string, number>;
  /** Focused windows → `focusChangedAt` (D52). Call `recompute()` when it changes. */
  focusedSinceMs?: () => ReadonlyMap<string, number>;
}

export interface Disposable {
  dispose(): void;
}

function ignored(filename: string | null): boolean {
  if (!filename) return false; // Windows may not report the name: re-read.
  const f = filename.toLowerCase();
  return f.endsWith('.tmp') || f.endsWith('.lock');
}

export class SessionStore implements Disposable {
  private records: SessionRecord[] = [];
  private liveness: LivenessSnapshot | null = null;
  private interrupted = new Set<string>();
  /** "Probably answered" marks (D52): `sessionId` → `updatedAt`. */
  private answered = new Map<string, string>();
  private marks: ReadonlyMap<string, number> = new Map();
  private readonly detector: InterruptDetector;
  private _views: SessionView[] = [];
  private listeners = new Set<() => void>();
  private watchers: fs.FSWatcher[] = [];
  private timers: NodeJS.Timeout[] = [];
  private debounce: NodeJS.Timeout | undefined;
  private polling: NodeJS.Timeout | undefined;
  private reloading: Promise<void> | null = null;
  private reloadAgain = false;
  private disposed = false;
  private readonly now: () => number;

  constructor(private readonly opts: StoreOptions) {
    this.now = opts.now ?? Date.now;
    this.detector = opts.detector ?? new InterruptDetector();
  }

  get views(): readonly SessionView[] {
    return this._views;
  }

  /** Last process check read (D22). */
  get livenessSnapshot(): LivenessSnapshot | null {
    return this.liveness;
  }

  /** Sessions as the reporter wrote them (without derived states). */
  get sessionRecords(): readonly SessionRecord[] {
    return this.records;
  }

  onDidChange(fn: () => void): Disposable {
    this.listeners.add(fn);
    return { dispose: () => this.listeners.delete(fn) };
  }

  async start(): Promise<void> {
    const { sessions, state } = this.opts.paths;
    await fs.promises.mkdir(sessions, { recursive: true });
    await fs.promises.mkdir(state, { recursive: true });
    this.watch(sessions, (f) => !ignored(f));
    this.watch(state, (f) => !f || f.toLowerCase() === 'liveness.json');
    this.timers.push(setInterval(() => void this.reload(), this.opts.tickMs ?? 30_000));
    await this.reload();
  }

  private watch(dir: string, relevant: (filename: string | null) => boolean): void {
    try {
      const w = fs.watch(dir, (_ev, filename) => {
        if (relevant(filename ? filename.toString() : null)) this.schedule();
      });
      w.on('error', (err) => this.fallbackToPolling(err));
      this.watchers.push(w);
    } catch (err) {
      this.fallbackToPolling(err as Error);
    }
  }

  private fallbackToPolling(err: Error): void {
    if (this.polling || this.disposed) return;
    this.opts.onWatchError?.(err);
    this.restartPolling();
  }

  /** Reapplies `pollInterval` if the configuration changed (only if polling). */
  restartPolling(): void {
    if (this.polling) clearInterval(this.polling);
    this.polling = setInterval(() => void this.reload(), Math.max(500, this.opts.pollIntervalMs()));
  }

  get isPolling(): boolean {
    return this.polling !== undefined;
  }

  private schedule(): void {
    if (this.disposed) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => void this.reload(), this.opts.debounceMs ?? 150);
  }

  /** Re-reads sessions and liveness. Concurrent calls are coalesced. */
  reload(): Promise<void> {
    if (this.reloading) {
      this.reloadAgain = true;
      return this.reloading;
    }
    this.reloading = (async () => {
      try {
        do {
          this.reloadAgain = false;
          const [{ sessions }, liveness, answered] = await Promise.all([
            readSessionsDir(this.opts.paths.sessions),
            this.readLiveness(),
            readAnsweredMarks(this.opts.paths.answered),
          ]);
          this.records = sessions;
          this.liveness = liveness;
          this.answered = answered;
          this.interrupted = await this.detectInterruptions(sessions);
        } while (this.reloadAgain && !this.disposed);
      } catch {
        // Directory momentarily inaccessible: retried on the next event or tick.
      } finally {
        this.reloading = null;
      }
      this.recompute();
    })();
    return this.reloading;
  }

  /** Interrupted sessions and the time of their mark in the transcript (derived closures, D44). */
  get interruptionMarks(): ReadonlyMap<string, number> {
    return this.marks;
  }

  /** architecture.md 3.3, rule 6: sessions in `working` / `needs_*` interrupted according to their transcript. */
  private async detectInterruptions(records: readonly SessionRecord[]): Promise<Set<string>> {
    this.detector.retain(new Set(records.map((r) => r.sessionId)));
    const marks = new Map<string, number>();
    await Promise.all(
      records.map(async (r) => {
        if (!INTERRUPTIBLE.has(r.state) || !isTranscriptPath(r.transcriptPath)) return;
        const t = await this.detector.markTime(r.sessionId, r.transcriptPath, r.updatedAtMs);
        if (t !== null) marks.set(r.sessionId, t);
      }),
    );
    this.marks = marks;
    return new Set(marks.keys());
  }

  private async readLiveness(): Promise<LivenessSnapshot | null> {
    try {
      return parseLiveness(await readFileWithRetry(this.opts.paths.liveness));
    } catch {
      return null;
    }
  }

  /** Recomputes derived states without re-reading (configuration change, timers). */
  recompute(): void {
    if (this.disposed) return;
    const ctx = {
      nowMs: this.now(),
      staleMinutes: this.opts.staleMinutes(),
      liveness: this.liveness,
      interrupted: this.interrupted,
      focusLostAtMs: this.opts.focusLostAtMs?.(),
      focusedSinceMs: this.opts.focusedSinceMs?.(),
      answered: this.answered,
    };
    this._views = this.records.map((r) => deriveView(r, ctx));
    this.persistAnswered();
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch {
        // A broken listener does not stop the others.
      }
    }
  }

  /**
   * D52: the first time a session becomes "probably answered", the mark is saved
   * so it does not go back to red if its window's registry entry changes later (`focusLostAt`
   * is lost on reload, or the focus of a focused window).
   * Several windows may write the same mark: the content is identical.
   */
  private persistAnswered(): void {
    for (const v of this._views) {
      const r = v.record;
      if (v.derived !== 'answered' || this.answered.get(r.sessionId) === r.updatedAt) continue;
      this.answered.set(r.sessionId, r.updatedAt);
      writeAnsweredMark(this.opts.paths.answered, r.sessionId, r.updatedAt).catch(() => {
        // Without a mark, the state keeps coming from the registry while `focusLostAt` exists.
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const w of this.watchers) w.close();
    for (const t of this.timers) clearInterval(t);
    if (this.polling) clearInterval(this.polling);
    if (this.debounce) clearTimeout(this.debounce);
    this.watchers = [];
    this.timers = [];
    this.listeners.clear();
  }
}
