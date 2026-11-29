// In-memory catalog and window registry, with their refresh (architecture.md 7.2, 7.4).
// No `vscode`: the extension subscribes with onDidChange and onStatus.

import * as fs from 'fs';
import { associate, CatalogProject, readCatalog, WORKSPACE_EXT } from './catalog';
import { readRegistry, RegistryEntry } from './navigation';
import { Disposable } from './store';
import { SessionRecord } from './types';

/** `off`: no setting; `missing`: the folder does not exist; `empty`: no `.code-workspace`. */
export type CatalogStatus = 'off' | 'missing' | 'empty' | 'ok';

export interface CatalogStoreOptions {
  windowsDir: string;
  pollIntervalMs: () => number;
  /** Whenever the status or the configured folder changes. */
  onStatus?: (status: CatalogStatus, folder: string | null) => void;
  debounceMs?: number;
  tickMs?: number;
}

export class CatalogStore implements Disposable {
  private folder: string | null = null;
  private _projects: CatalogProject[] = [];
  private _registry = new Map<string, RegistryEntry>();
  private _status: CatalogStatus = 'off';
  private signature = '';
  private focusSignature = '';
  private focusListeners = new Set<() => void>();
  private lastStatusKey = '';
  private listeners = new Set<() => void>();
  private registryWatcher: fs.FSWatcher | undefined;
  private folderWatcher: fs.FSWatcher | undefined;
  private tick: NodeJS.Timeout | undefined;
  private polling: NodeJS.Timeout | undefined;
  private debounce: NodeJS.Timeout | undefined;
  private reloading: Promise<void> | null = null;
  private reloadAgain = false;
  private disposed = false;

  constructor(private readonly opts: CatalogStoreOptions) {}

  get projects(): readonly CatalogProject[] {
    return this._projects;
  }

  get registry(): ReadonlyMap<string, RegistryEntry> {
    return this._registry;
  }

  get status(): CatalogStatus {
    return this._status;
  }

  get workspacesFolder(): string | null {
    return this.folder;
  }

  /** There is a catalog to show (architecture.md 7.2: with no folder or an empty one, the view works without a catalog). */
  get active(): boolean {
    return this._status === 'ok';
  }

  projectFor(rec: SessionRecord): CatalogProject | null {
    return this.active ? associate(rec, this._projects, this._registry) : null;
  }

  onDidChange(fn: () => void): Disposable {
    this.listeners.add(fn);
    return { dispose: () => this.listeners.delete(fn) };
  }

  /** Focus changes in the registry (architecture.md 7.10). They do not fire onDidChange: the tree does not use them. */
  onDidChangeFocus(fn: () => void): Disposable {
    this.focusListeners.add(fn);
    return { dispose: () => this.focusListeners.delete(fn) };
  }

  async start(folder: string | null): Promise<void> {
    await fs.promises.mkdir(this.opts.windowsDir, { recursive: true }).catch(() => undefined);
    this.registryWatcher = this.watch(
      this.opts.windowsDir,
      (f) => !f || f.toLowerCase().endsWith('.json'),
      () => this.startPolling(),
    );
    // The tick also discovers a folder that did not exist when it was configured.
    this.tick = setInterval(() => void this.reload(), this.opts.tickMs ?? 30_000);
    await this.setFolder(folder);
  }

  async setFolder(folder: string | null): Promise<void> {
    this.folder = folder;
    this.lastStatusKey = '';
    this.watchFolder();
    await this.reload();
  }

  private watchFolder(): void {
    this.folderWatcher?.close();
    this.folderWatcher = undefined;
    if (!this.folder) return;
    const folder = this.folder;
    if (!fs.existsSync(folder)) return; // `missing`: the tick retries and reloadOnce watches it when it appears.
    this.folderWatcher = this.watch(
      folder,
      (f) => !f || f.toLowerCase().endsWith(WORKSPACE_EXT),
      () => {
        // Folder deleted or watcher broken: release it so it can be watched again if it reappears.
        this.folderWatcher?.close();
        this.folderWatcher = undefined;
        if (fs.existsSync(folder)) this.startPolling();
        this.schedule();
      },
    );
  }

  private watch(dir: string, relevant: (f: string | null) => boolean, onError: () => void): fs.FSWatcher | undefined {
    try {
      const w = fs.watch(dir, (_ev, filename) => {
        if (relevant(filename ? filename.toString() : null)) this.schedule();
      });
      w.on('error', onError);
      return w;
    } catch {
      onError();
      return undefined;
    }
  }

  private startPolling(): void {
    if (this.polling || this.disposed) return;
    this.restartPolling();
  }

  /** Reapplies `pollInterval` (only if polling). */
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

  reload(): Promise<void> {
    if (this.reloading) {
      this.reloadAgain = true;
      return this.reloading;
    }
    this.reloading = (async () => {
      try {
        do {
          this.reloadAgain = false;
          await this.reloadOnce();
        } while (this.reloadAgain && !this.disposed);
      } catch {
        // Retried on the next event or tick.
      } finally {
        this.reloading = null;
      }
    })();
    return this.reloading;
  }

  private async reloadOnce(): Promise<void> {
    const folder = this.folder;
    const [projects, registry] = await Promise.all([
      folder ? readCatalog(folder) : Promise.resolve([] as CatalogProject[]),
      readRegistry(this.opts.windowsDir),
    ]);
    if (this.disposed || folder !== this.folder) return;
    const status: CatalogStatus = !folder ? 'off' : projects === null ? 'missing' : projects.length ? 'ok' : 'empty';
    // The folder appeared after being configured: start watching it.
    if (status !== 'missing' && folder && !this.folderWatcher) this.watchFolder();

    this._projects = projects ?? [];
    this._registry = new Map(registry.map((e) => [e.windowId, e]));
    this._status = status;

    const statusKey = `${status}|${folder ?? ''}`;
    if (statusKey !== this.lastStatusKey) {
      this.lastStatusKey = statusKey;
      this.opts.onStatus?.(status, folder);
    }
    const focusSignature = JSON.stringify(registry.map((e) => [e.windowId, e.pid, e.focused, e.focusChangedAtMs, e.focusLostAtMs]));
    if (focusSignature !== this.focusSignature) {
      this.focusSignature = focusSignature;
      this.emit(this.focusListeners);
    }
    // Focus is left out of the signature: switching windows does not redraw the tree.
    const signature = JSON.stringify([
      status,
      this._projects,
      registry.map((e) => [e.windowId, e.pid, e.workspaceFile, e.folders]),
    ]);
    if (signature === this.signature) return;
    this.signature = signature;
    this.emit(this.listeners);
  }

  private emit(listeners: Set<() => void>): void {
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch {
        // A broken listener does not stop the others.
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.registryWatcher?.close();
    this.folderWatcher?.close();
    if (this.tick) clearInterval(this.tick);
    if (this.polling) clearInterval(this.polling);
    if (this.debounce) clearTimeout(this.debounce);
    this.listeners.clear();
    this.focusListeners.clear();
  }
}
