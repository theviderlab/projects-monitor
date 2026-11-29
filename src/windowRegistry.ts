// Window identity (D18, D21) and window registry (D20).

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { writeFileAtomic } from './core/atomic';
import { MonitorPaths } from './core/paths';
import { computeWindowId } from './core/window';
import { recordWindow, WindowsMapFileError } from './core/windowsMap';

export const WINDOW_ENV = 'PROJECTS_MONITOR_WINDOW';

export interface WorkspaceInfo {
  /** URI that identifies the window (saved or unsaved workspace, or first folder). */
  identityUri: string | null;
  /** Path of the `.code-workspace`; `null` if it is a loose folder or an `untitled:` workspace. */
  workspaceFile: string | null;
  folders: string[];
}

export function currentWorkspace(): WorkspaceInfo {
  const wsFile = vscode.workspace.workspaceFile;
  const folders = vscode.workspace.workspaceFolders ?? [];
  return {
    identityUri: wsFile?.toString() ?? folders[0]?.uri.toString() ?? null,
    workspaceFile: wsFile?.scheme === 'file' ? wsFile.fsPath : null,
    folders: folders.filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath),
  };
}

export function computeCurrentWindowId(): string {
  return computeWindowId(currentWorkspace().identityUri);
}

/**
 * Publishes `PROJECTS_MONITOR_WINDOW` for the integrated terminals (persistent collection:
 * restored terminals already receive it, and with D21 the value stays correct) and
 * for the `claude.exe` the official extension launches in this extension host.
 */
export function publishWindowEnv(context: vscode.ExtensionContext, windowId: string): void {
  const coll = context.environmentVariableCollection;
  coll.persistent = true;
  coll.description = 'Lets Projects Monitor know which window each Claude Code session runs in.';
  coll.replace(WINDOW_ENV, windowId);
  process.env[WINDOW_ENV] = windowId;
}

export class WindowRegistry implements vscode.Disposable {
  private readonly file: string;
  private readonly subs: vscode.Disposable[];
  private _focusChangedAtMs = Date.now();
  /** Last focus loss (D52); `null` if it has not lost it since activation. */
  private focusLostAtMs: number | null = null;
  private lastFocused = vscode.window.state.focused;
  private readonly mapFile: string;
  private readonly mapLock: string;
  private mappingKey: string | null = null;
  private reportedMapError = false;

  constructor(
    paths: MonitorPaths,
    readonly windowId: string,
    /** `time\windows.json` unreadable: not rewritten (D45). */
    private readonly onMappingError?: (err: WindowsMapFileError, file: string) => void,
  ) {
    this.file = path.join(paths.windows, `${windowId}.json`);
    this.mapFile = paths.timeWindows;
    this.mapLock = paths.timeWindowsLock;
    this.subs = [
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.publish()),
      // Focus is shared to decide whether a toast is shown (D39).
      vscode.window.onDidChangeWindowState((s) => {
        if (s.focused === this.lastFocused) return; // other state changes (e.g. `active`)
        this.lastFocused = s.focused;
        this._focusChangedAtMs = Date.now();
        // D52: this window's blocks before this time count as answered.
        if (!s.focused) this.focusLostAtMs = this._focusChangedAtMs;
        void this.publish();
      }),
    ];
  }

  /** Last focus change of this window (or the activation). */
  get focusChangedAtMs(): number {
    return this._focusChangedAtMs;
  }

  async publish(): Promise<void> {
    const ws = currentWorkspace();
    const entry = {
      windowId: this.windowId,
      pid: process.pid,
      workspaceFile: ws.workspaceFile,
      folders: ws.folders,
      focused: vscode.window.state.focused,
      focusChangedAt: new Date(this._focusChangedAtMs).toISOString(),
      ...(this.focusLostAtMs !== null ? { focusLostAt: new Date(this.focusLostAtMs).toISOString() } : {}),
      updatedAt: new Date().toISOString(),
    };
    try {
      await writeFileAtomic(this.file, JSON.stringify(entry, null, 2));
    } catch {
      // Without a registry, navigation falls back to projectDir (architecture.md 8). Not fatal.
    }
    await this.recordMapping(ws);
  }

  /** time\windows.json (D45): only on registration or if the workspace changed, not on every focus change. */
  private async recordMapping(ws: WorkspaceInfo): Promise<void> {
    const key = JSON.stringify([ws.workspaceFile, ws.folders]);
    if (key === this.mappingKey || (!ws.workspaceFile && !ws.folders.length)) return;
    try {
      await recordWindow(this.mapFile, this.mapLock, this.windowId, { workspaceFile: ws.workspaceFile, folders: ws.folders });
      this.mappingKey = key;
    } catch (err) {
      // Retried on the next publish. An unreadable file is reported only once.
      if (err instanceof WindowsMapFileError && !this.reportedMapError) {
        this.reportedMapError = true;
        this.onMappingError?.(err, this.mapFile);
      }
    }
  }

  /** Deleted in deactivate; if the window dies, the process check purges it. */
  dispose(): void {
    for (const s of this.subs) s.dispose();
    try {
      fs.rmSync(this.file, { force: true });
    } catch {
      // Ignored.
    }
  }
}
