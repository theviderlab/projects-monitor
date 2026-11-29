// projectsMonitor.focusSession (architecture.md 8) and opening catalog projects (architecture.md 7.3).

import * as fs from 'fs';
import * as vscode from 'vscode';
import {
  chooseTarget,
  findCodeCli,
  isSessionInThisWindow,
  readRegistryEntry,
  runCode,
} from './core/navigation';
import { MonitorPaths } from './core/paths';
import { processExists } from './core/processes';
import { S } from './core/strings';
import { SessionRecord } from './core/types';
import { currentWorkspace } from './windowRegistry';

export class SessionNavigator {
  private cli: string | null | undefined;

  constructor(
    private readonly paths: MonitorPaths,
    private readonly windowId: string,
    /** `.code-workspace` of the project associated with the session (architecture.md 7.2), if there is a catalog. */
    private readonly catalogFile: (rec: SessionRecord) => string | null,
  ) {}

  isThisWindow(rec: SessionRecord): boolean {
    return isSessionInThisWindow(rec, {
      windowId: this.windowId,
      extensionHostPid: process.pid,
      folders: currentWorkspace().folders,
    });
  }

  async focus(rec: SessionRecord): Promise<void> {
    if (this.isThisWindow(rec)) {
      void vscode.window.showInformationMessage(S.inThisWindow);
      return;
    }
    const entry = rec.host.windowId ? await readRegistryEntry(this.paths.windows, rec.host.windowId) : null;
    const target = chooseTarget(rec, entry, entry?.pid != null && processExists(entry.pid), this.catalogFile(rec));
    if (!target) {
      void vscode.window.showWarningMessage(S.noTarget);
      return;
    }
    if (!fs.existsSync(target.path)) {
      void vscode.window.showWarningMessage(S.targetMissing(target.path));
      return;
    }
    await this.launch(target.path);
  }

  /** `code "<file>.code-workspace"`: focuses the window that has it open or opens a new one (spike S13). */
  async openWorkspace(file: string): Promise<void> {
    if (!fs.existsSync(file)) {
      void vscode.window.showWarningMessage(S.workspaceMissing(file));
      return;
    }
    await this.launch(file);
  }

  /** Steps 3 and 4 of architecture.md 8. */
  private async launch(target: string): Promise<void> {
    if (this.cli === undefined) this.cli = findCodeCli(vscode.env.appRoot, process.execPath);
    try {
      await runCode(this.cli, target);
    } catch {
      const choice = await vscode.window.showWarningMessage(S.focusFailed(target), S.openHere);
      if (choice === S.openHere) {
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(target), { forceNewWindow: false });
      }
    }
  }
}
