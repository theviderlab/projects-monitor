// Project → sessions tree (architecture.md 7.3). With a catalog: all projects in
// stable order and the Other group (D29) at the end; without a catalog: groups by `projectDir`.

import * as vscode from 'vscode';
import { buildCatalogTree, CatalogGroup, remoteLabel, WindowTreeTarget } from './core/catalog';
import { CatalogStore } from './core/catalogStore';
import { projectSummary, relativeTime, sessionDescription, sessionDetail, sessionLabel, stateLabel } from './core/format';
import { groupByProject, ProjectGroup, projectIconState } from './core/projects';
import { SessionStore } from './core/store';
import { STATE_LABEL, S } from './core/strings';
import { DerivedReason, DisplayState, SessionRecord, SessionView } from './core/types';
import { Tooltip } from './tooltip';

export const STATE_ICON: Readonly<Record<DisplayState, [string, string | undefined]>> = {
  needs_permission: ['bell-dot', 'charts.red'],
  needs_answer: ['comment-discussion', 'charts.orange'],
  error: ['error', 'charts.red'],
  stale: ['warning', 'descriptionForeground'],
  working: ['sync~spin', 'charts.yellow'],
  idle: ['check', 'charts.green'],
  ended: ['circle-slash', 'disabledForeground'],
};

// Namespaced so other extensions' `viewItem == x` menu contributions (which
// often omit a `view ==` guard) don't attach buttons to our items.
const CONTEXT_VALUE: Readonly<Record<DisplayState, string>> = {
  needs_permission: 'projectsMonitor.needsPermission',
  needs_answer: 'projectsMonitor.needsAnswer',
  error: 'projectsMonitor.error',
  stale: 'projectsMonitor.stale',
  working: 'projectsMonitor.working',
  idle: 'projectsMonitor.idle',
  ended: 'projectsMonitor.ended',
};

/** Project icon with its timer running (D50): yellow, like what is in progress. */
const TIMER_ICON: [string, string] = ['watch', 'charts.yellow'];

/** "Probably answered" (D52): the permission bell, in the yellow of what is in progress. */
const ANSWERED_ICON: [string, string] = ['bell', 'charts.yellow'];

/** Icon and color of a session: those of its state, except "probably answered" (D52). */
export function viewIconSpec(v: SessionView): readonly [string, string | undefined] {
  return v.derived === 'answered' ? ANSWERED_ICON : STATE_ICON[v.state];
}

export function stateIcon(state: DisplayState): vscode.ThemeIcon {
  return themeIcon(STATE_ICON[state]);
}

function themeIcon([id, color]: readonly [string, string | undefined]): vscode.ThemeIcon {
  return new vscode.ThemeIcon(id, color ? new vscode.ThemeColor(color) : undefined);
}

/** A project's icon (D50) and its id for the tooltip; `fallback` with no sessions and no timer. */
function projectIcon(top: SessionView | null, timer: boolean, fallback: string): [vscode.ThemeIcon, string] {
  const s = projectIconState(top, timer);
  const spec =
    s === 'timer' ? TIMER_ICON : s === 'answered' ? ANSWERED_ICON : s ? STATE_ICON[s] : ([fallback, undefined] as const);
  return [themeIcon(spec), spec[0]];
}

export type Node =
  | { kind: 'project'; group: CatalogGroup }
  | { kind: 'folder'; group: ProjectGroup; inOther: boolean }
  | { kind: 'other'; groups: ProjectGroup[] }
  | { kind: 'session'; view: SessionView };

export interface TreeContext {
  isThisWindow(rec: SessionRecord): boolean;
  snoozedUntil(sessionId: string): number | null;
  projectName(rec: SessionRecord): string;
  /** Priority project (D40): marked with ★. */
  isPriority(name: string): boolean;
  /** Manual timer running in the project (D47): `{ elapsed: '1:23', since: '13:00' }`. */
  timer(name: string): { elapsed: string; since: string } | null;
}

const ROOT = Symbol('root');

/** Second argument of the commands a click in the tree triggers (D51). */
export const FROM_TREE = 'fromTree';

export class SessionTreeProvider implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly subs: { dispose(): void }[];

  constructor(
    private readonly store: SessionStore,
    private readonly catalog: CatalogStore,
    private readonly ctx: TreeContext,
  ) {
    this.subs = [store.onDidChange(() => this.refresh()), catalog.onDidChange(() => this.refresh())];
  }

  /**
   * Children already handed out, per parent (`ROOT` for the root), and each node's parent.
   * `TreeView.reveal` finds the node by object identity: the same objects must always be
   * returned until the next refresh (D51).
   */
  private children = new Map<Node | typeof ROOT, Node[]>();
  private parents = new WeakMap<Node, Node>();

  refresh(): void {
    this.children.clear();
    this.emitter.fire(undefined);
  }

  getChildren(node?: Node): Node[] {
    const key = node ?? ROOT;
    let out = this.children.get(key);
    if (!out) {
      out = this.buildChildren(node);
      this.children.set(key, out);
      if (node) for (const c of out) this.parents.set(c, node);
    }
    return out;
  }

  getParent(node: Node): Node | undefined {
    return this.parents.get(node);
  }

  /** Root or Other node that corresponds to the window (D51). */
  nodeFor(target: WindowTreeTarget): Node | undefined {
    const roots = this.getChildren();
    if (target.kind === 'project') {
      return roots.find((n) => n.kind === 'project' && n.group.project.key === target.key);
    }
    const isGroup = (n: Node) => n.kind === 'folder' && n.group.key === target.key;
    const top = roots.find(isGroup);
    if (top) return top;
    const other = roots.find((n) => n.kind === 'other');
    return other && this.getChildren(other).find(isGroup);
  }

  private buildChildren(node?: Node): Node[] {
    if (!node) {
      if (!this.catalog.active) {
        return groupByProject(this.store.views).map((group) => ({ kind: 'folder', group, inOther: false }));
      }
      const t = buildCatalogTree(this.store.views, this.catalog.projects, this.catalog.registry);
      const out: Node[] = t.projects.map((group) => ({ kind: 'project', group }));
      if (t.other.length) out.push({ kind: 'other', groups: t.other });
      return out;
    }
    switch (node.kind) {
      case 'project':
      case 'folder':
        return node.group.sessions.map((view) => ({ kind: 'session', view }));
      case 'other':
        return node.groups.map((group) => ({ kind: 'folder', group, inOther: true }));
      default:
        return [];
    }
  }

  getTreeItem(node: Node): vscode.TreeItem {
    switch (node.kind) {
      case 'project':
        return this.projectItem(node.group);
      case 'folder':
        return this.folderItem(node.group, node.inOther);
      case 'other':
        return this.otherItem();
      default:
        return this.sessionItem(node.view);
    }
  }

  private projectItem(g: CatalogGroup): vscode.TreeItem {
    const p = g.project;
    const item = new vscode.TreeItem(
      p.name,
      g.sessions.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
    );
    item.id = `ws:${p.key}`;
    const priority = this.ctx.isPriority(p.name);
    const timer = this.ctx.timer(p.name);
    item.description = decorate(
      priority,
      timer,
      g.sessions.length ? projectSummary(g.sessions) : p.remote ? remoteLabel(p.remote) : undefined,
    );
    const idle = p.remote ? 'remote' : g.open ? 'folder-opened' : 'folder';
    const [icon, iconId] = projectIcon(g.top, !!timer, idle);
    item.iconPath = icon;
    const tip = new Tooltip().heading(iconId, p.name);
    if (g.sessions.length) tip.line(projectSummary(g.sessions));
    tip.rule().field(S.workspaceFile, p.file);
    if (p.remote) tip.field(S.remote, remoteLabel(p.remote));
    const folders = p.remote ? p.remoteFolders : p.folders;
    tip.field(S.folders, folders.length ? folders.join(' · ') : S.noFolders);
    if (p.remote) tip.note(S.remoteNoSessions, 'info');
    if (priority) tip.note(S.priorityProject, 'star-full');
    if (timer) tip.note(S.timerRunningSince(timer.since), 'watch');
    if (g.open) tip.note(S.openInWindow, 'window');
    if (p.error) tip.note(S.unreadableWorkspace(p.error), 'warning');
    item.tooltip = tip.md;
    item.contextValue = timer ? 'projectsMonitor.project.timer' : 'projectsMonitor.project';
    item.command = { command: 'projectsMonitor.openProject', title: S.go, arguments: [p.file, FROM_TREE] };
    return item;
  }

  private folderItem(g: ProjectGroup, inOther: boolean): vscode.TreeItem {
    const item = new vscode.TreeItem(g.name, vscode.TreeItemCollapsibleState.Expanded);
    item.id = inOther ? `other:${g.key}` : `project:${g.key}`;
    const priority = this.ctx.isPriority(g.name);
    const timer = this.ctx.timer(g.name);
    item.description = decorate(priority, timer, projectSummary(g.sessions));
    item.iconPath = projectIcon(g.top, !!timer, 'folder')[0];
    const tip = new Tooltip().line(g.dir ?? S.unknownProject);
    if (priority) tip.note(S.priorityProject, 'star-full');
    if (timer) tip.note(S.timerRunningSince(timer.since), 'watch');
    item.tooltip = tip.md;
    item.contextValue = timer ? 'projectsMonitor.folderGroup.timer' : 'projectsMonitor.folderGroup';
    return item;
  }

  private otherItem(): vscode.TreeItem {
    const item = new vscode.TreeItem(S.otherGroup, vscode.TreeItemCollapsibleState.Expanded);
    item.id = 'other';
    item.iconPath = new vscode.ThemeIcon('folder-library');
    item.tooltip = S.otherTooltip;
    item.contextValue = 'projectsMonitor.otherGroup';
    return item;
  }

  private sessionItem(v: SessionView): vscode.TreeItem {
    const r = v.record;
    const now = Date.now();
    const item = new vscode.TreeItem(sessionLabel(v), vscode.TreeItemCollapsibleState.None);
    item.id = r.sessionId;
    const snoozedUntil = this.ctx.snoozedUntil(r.sessionId);
    item.description = sessionDescription(v, now) + (snoozedUntil ? ` · ${S.snoozed}` : '');
    item.iconPath = themeIcon(viewIconSpec(v));
    item.contextValue = CONTEXT_VALUE[v.state];
    item.command = { command: 'projectsMonitor.focusSession', title: S.go, arguments: [r.sessionId, FROM_TREE] };

    item.tooltip = sessionTooltip(v, this.ctx, snoozedUntil, now).md;
    return item;
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.emitter.dispose();
  }
}

/**
 * A project's `description`: `★` if it is a priority project (D40) and its timer's time
 * (D47) before the summary: `★ 1:23 · 1 working`. The clock goes in the icon (D50).
 */
function decorate(
  priority: boolean,
  timer: { elapsed: string } | null,
  description: string | undefined,
): string | undefined {
  const text = [timer ? timer.elapsed : null, description].filter(Boolean).join(' · ');
  if (!priority) return text || undefined;
  return text ? `★ ${text}` : '★';
}

const DERIVED_NOTE: Readonly<Record<DerivedReason, (v: SessionView) => string>> = {
  process_gone: () => S.derivedProcessGone,
  idle_timeout: () => S.derivedIdleTimeout,
  interrupted: () => S.derivedInterrupted,
  stale: (v) => S.derivedStale(STATE_LABEL[v.record.state]),
  answered: (v) => S.derivedAnswered(STATE_LABEL[v.record.state]),
};

function sessionTooltip(v: SessionView, ctx: TreeContext, snoozedUntil: number | null, now: number): Tooltip {
  const r = v.record;
  const tip = new Tooltip().heading(viewIconSpec(v)[0], `${stateLabel(v)} · ${relativeTime(now - r.updatedAtMs)}`);
  if (v.derived) tip.note(DERIVED_NOTE[v.derived](v));
  if (r.sessionTitle) tip.line(r.sessionTitle);
  tip.rule().field(S.tooltipProject, ctx.projectName(r)).field(S.tooltipPath, r.projectDir);
  if (r.cwd && r.projectDir && r.cwd.toLowerCase() !== r.projectDir.toLowerCase()) tip.field(S.tooltipCwd, r.cwd);
  tip.field(S.tooltipModel, r.model);
  const detail = sessionDetail(v);
  if (detail && v.state !== 'idle' && v.state !== 'ended') tip.field(S.tooltipMessage, detail);
  tip.field(S.tooltipLastReply, r.lastAssistantMessage);
  tip.field(S.tooltipUpdated, new Date(r.updatedAtMs).toLocaleString());
  if (snoozedUntil) tip.note(S.snoozedUntil(new Date(snoozedUntil).toLocaleTimeString()), 'bell-slash');
  if (ctx.isThisWindow(r)) tip.field(S.tooltipWindow, S.thisWindow);
  return tip;
}
