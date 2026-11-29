// Status bar with counts per state (architecture.md 7.5).

import * as vscode from 'vscode';
import { countStates, sortByUrgency } from './core/derive';
import { relativeTime, stateLabel, statusBarText } from './core/format';
import { SessionStore } from './core/store';
import { S } from './core/strings';
import { SessionRecord } from './core/types';
import { Tooltip } from './tooltip';
import { viewIconSpec } from './tree';

export class StatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly subs: { dispose(): void }[];

  constructor(
    private readonly store: SessionStore,
    command: string,
    private readonly projectName: (rec: SessionRecord) => string,
    onNamesChanged: (fn: () => void) => { dispose(): void },
  ) {
    this.item = vscode.window.createStatusBarItem('projectsMonitor.status', vscode.StatusBarAlignment.Left, 100);
    this.item.name = S.viewTitle;
    this.item.command = command;
    this.subs = [store.onDidChange(() => this.update()), onNamesChanged(() => this.update())];
    this.update();
    this.item.show();
  }

  private update(): void {
    const views = this.store.views;
    this.item.text = statusBarText(views);
    const c = countStates(views);
    this.item.backgroundColor =
      c.needsYou > 0 ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;

    const live = sortByUrgency(views.filter((v) => v.state !== 'ended'));
    const now = Date.now();
    const tip = new Tooltip().heading('pulse', S.statusBarTooltipHeader).rule();
    if (!live.length) tip.line(S.statusBarNone);
    for (const v of live) {
      tip.line(
        `${this.projectName(v.record)} — ${stateLabel(v)} (${relativeTime(now - v.record.updatedAtMs)})`,
        viewIconSpec(v)[0],
      );
    }
    this.item.tooltip = tip.md;
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.item.dispose();
  }
}
