// Time report (D48): a single, reused webview. All the computation and the HTML
// are in src/core/ (timeTracking.ts, report.ts, reportsFile.ts); this module reads the data,
// shows the page, forwards the messages and does what needs the VS Code API (save
// dialog, notifications).

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CatalogProject } from './core/catalog';
import { FileLockBusyError } from './core/fileLock';
import { mergeProjectNames, sameProject } from './core/manualTime';
import { MonitorPaths } from './core/paths';
import { buildReport, csvFileName, parseReportMessage, renderReportHtml, ReportMessage, ReportModel, toCsv } from './core/report';
import { defaultRange, lastEndFor, markReported, readReports, ReportsFileError } from './core/reportsFile';
import { S } from './core/strings';
import { addDays, buildSpans, dayOf, loadTimeLogs, projectDays, projectsWithTime } from './core/timeTracking';
import { SessionView } from './core/types';
import { readWindowsMap } from './core/windowsMap';

const VIEW_TYPE = 'projectsMonitor.timeReport';
const KEY_BREAKDOWN = 'projectsMonitor.report.showBreakdown';
const KEY_EXPORT_DIR = 'projectsMonitor.report.exportDir';

export interface ReportPanelOptions {
  paths: MonitorPaths;
  /** Catalog (architecture.md 10.6: all its projects go to the selector); empty without `workspacesFolder`. */
  catalogProjects: () => readonly CatalogProject[];
  /** This window's project per architecture.md 10.3 (catalog or Other), or `null`. */
  currentProject: () => string | null;
  views: () => readonly SessionView[];
  staleMinutes: () => number;
  /** To remember the breakdown and the folder of the last CSV. */
  memento: vscode.Memento;
}

interface ReportState {
  project: string;
  from: string;
  to: string;
}

export class ReportPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private state: ReportState | undefined;
  private model: ReportModel | undefined;
  /** Only the last requested render is applied (messages can arrive back to back). */
  private renderSeq = 0;

  constructor(private readonly opts: ReportPanelOptions) {}

  /** `showTimeReport`: from the tree, `project` is the node's (architecture.md 10.6). */
  async show(project?: string): Promise<void> {
    let chosen = project ?? null;
    if (!chosen) {
      const names = await this.projectNames();
      const current = this.opts.currentProject();
      chosen = (current && names.find((n) => sameProject(n, current))) ?? names[0] ?? null;
    }
    if (!chosen) {
      void vscode.window.showInformationMessage(S.noTimeData);
      return;
    }
    this.state = { project: chosen, ...(await this.rangeFor(chosen)) };
    if (this.panel) {
      this.panel.reveal();
    } else {
      this.panel = vscode.window.createWebviewPanel(VIEW_TYPE, S.reportTitle, vscode.ViewColumn.Active, {
        enableScripts: true,
        localResourceRoots: [],
      });
      this.panel.onDidDispose(() => {
        this.panel = undefined;
        this.model = undefined;
      });
      this.panel.webview.onDidReceiveMessage((m: unknown) => {
        const msg = parseReportMessage(m);
        if (msg) void this.onMessage(msg);
      });
    }
    await this.render();
  }

  dispose(): void {
    this.panel?.dispose();
  }

  private async rangeFor(project: string): Promise<{ from: string; to: string }> {
    const reports = await readReports(this.opts.paths.timeReports);
    return defaultRange(lastEndFor(reports, project), dayOf(Date.now()));
  }

  /** Catalog (in its order) and then the other names with time, alphabetical (architecture.md 10.6). */
  private async projectNames(): Promise<string[]> {
    const { spans } = await this.compute();
    return mergeProjectNames(this.opts.catalogProjects().map((p) => p.name), projectsWithTime(spans));
  }

  private async compute() {
    const nowMs = Date.now();
    const [logs, windows] = await Promise.all([loadTimeLogs(this.opts.paths), readWindowsMap(this.opts.paths.timeWindows)]);
    const spans = buildSpans(logs, {
      projects: this.opts.catalogProjects(),
      windows: windows.windows,
      nowMs,
      staleMs: this.opts.staleMinutes() * 60_000,
      views: new Map(this.opts.views().map((v) => [v.record.sessionId, v])),
    });
    return { spans, unreadable: logs.unreadable.length };
  }

  private async render(): Promise<void> {
    const seq = ++this.renderSeq;
    const st = this.state;
    if (!this.panel || !st) return;
    const [{ spans, unreadable }, reports] = await Promise.all([this.compute(), readReports(this.opts.paths.timeReports)]);
    if (seq !== this.renderSeq || !this.panel) return;
    const names = mergeProjectNames(this.opts.catalogProjects().map((p) => p.name), projectsWithTime(spans), [st.project]);
    const model = buildReport(st.project, st.from, st.to, projectDays(spans, st.project, st.from, st.to));
    this.model = model;
    this.panel.title = S.reportPanelTitle(st.project);
    this.panel.webview.html = renderReportHtml({
      model,
      projects: names,
      lastEnd: lastEndFor(reports, st.project),
      showBreakdown: this.opts.memento.get<boolean>(KEY_BREAKDOWN, false),
      unreadable,
      nonce: crypto.randomBytes(16).toString('hex'),
    });
  }

  private async onMessage(msg: ReportMessage): Promise<void> {
    const st = this.state;
    if (!st) return;
    switch (msg.type) {
      case 'change':
        // Another project: its own default range (From depends on its last report).
        if (!sameProject(msg.project, st.project)) this.state = { project: msg.project, ...(await this.rangeFor(msg.project)) };
        else this.state = { project: st.project, from: msg.from, to: msg.to };
        return this.render();
      case 'refresh':
        return this.render();
      case 'breakdown':
        await this.opts.memento.update(KEY_BREAKDOWN, msg.on);
        return;
      case 'export':
        return this.exportCsv();
      case 'mark':
        return this.markReported();
      case 'copied':
        void vscode.window.showInformationMessage(S.imageCopied);
        return;
      case 'copyFailed':
        void vscode.window.showErrorMessage(S.imageCopyFailed(msg.error));
        return;
    }
  }

  private async exportCsv(): Promise<void> {
    const m = this.model;
    if (!m || m.invalid) return;
    const dir = this.opts.memento.get<string>(KEY_EXPORT_DIR) ?? path.join(os.homedir(), 'Documents');
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(path.join(dir, csvFileName(m))),
      filters: { [S.csvFilter]: ['csv'] },
      title: S.exportCsv,
    });
    if (!uri) return;
    try {
      // UTF-8 without BOM (architecture.md 10.6).
      await fs.promises.writeFile(uri.fsPath, toCsv(m), 'utf8');
    } catch (err) {
      void vscode.window.showErrorMessage(S.csvWriteFailed((err as Error).message));
      return;
    }
    await this.opts.memento.update(KEY_EXPORT_DIR, path.dirname(uri.fsPath));
    // `lastEnd` only if the file was written successfully (architecture.md 10.6).
    const lastEnd = await this.saveLastEnd(m);
    if (lastEnd) void vscode.window.showInformationMessage(S.csvExported(uri.fsPath, m.project, addDays(lastEnd, 1)));
    else void vscode.window.showWarningMessage(S.csvSavedNotMarked(uri.fsPath));
  }

  private async markReported(): Promise<void> {
    const m = this.model;
    if (!m || m.invalid) return;
    const lastEnd = await this.saveLastEnd(m);
    if (lastEnd) void vscode.window.showInformationMessage(S.markedReported(m.project, lastEnd, addDays(lastEnd, 1)));
  }

  /** Saves `lastEnd` (never going back) and shows the report again; `null` if it could not. */
  private async saveLastEnd(m: ReportModel): Promise<string | null> {
    const p = this.opts.paths;
    try {
      const lastEnd = await markReported(p.timeReports, p.timeReportsLock, m.project, m.to);
      await this.render();
      return lastEnd;
    } catch (err) {
      if (err instanceof FileLockBusyError) {
        void vscode.window.showWarningMessage(S.reportsBusy);
      } else if (err instanceof ReportsFileError) {
        const text = err.reason === 'version' ? S.reportsNewerVersion(p.timeReports) : S.reportsUnreadable(p.timeReports);
        void Promise.resolve(vscode.window.showWarningMessage(text, S.openFile)).then((c) => {
          if (c === S.openFile) void vscode.window.showTextDocument(vscode.Uri.file(p.timeReports));
        });
      } else {
        void vscode.window.showErrorMessage(S.reportsWriteFailed((err as Error).message));
      }
      return null;
    }
  }
}
