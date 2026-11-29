// QuickPicks (architecture.md 7.5): `openPanel` with all sessions by urgency and `openProject*` with
// the catalog projects.

import * as vscode from 'vscode';
import { buildCatalogTree, CatalogProject, projectPickOrder, remoteLabel } from './core/catalog';
import { CatalogStore } from './core/catalogStore';
import { sortByUrgency } from './core/derive';
import { projectSummary, sessionDescription, sessionDetail, sessionLabel } from './core/format';
import { SessionStore } from './core/store';
import { S } from './core/strings';
import { SessionRecord, SessionView } from './core/types';
import { STATE_ICON, viewIconSpec } from './tree';

interface Item extends vscode.QuickPickItem {
  view: SessionView;
}

export async function showSessionsPick(
  store: SessionStore,
  projectName: (rec: SessionRecord) => string,
  onPick: (v: SessionView) => Promise<void>,
): Promise<void> {
  const now = Date.now();
  const views = sortByUrgency(store.views.filter((v) => v.state !== 'ended'));
  if (!views.length) {
    void vscode.window.showInformationMessage(S.statusBarNone);
    return;
  }
  const items: Item[] = views.map((v) => {
    const title = v.record.sessionTitle ? sessionLabel(v) : null;
    return {
      label: `$(${viewIconSpec(v)[0]}) ${projectName(v.record)}`,
      description: sessionDescription(v, now),
      detail: [title, sessionDetail(v)].filter(Boolean).join(' — ') || sessionLabel(v),
      view: v,
    };
  });
  const picked = await vscode.window.showQuickPick(items, {
    title: S.pickTitle,
    placeHolder: S.pickPlaceholder,
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (picked) await onPick(picked.view);
}

interface ProjectItem extends vscode.QuickPickItem {
  project: CatalogProject;
}

/** `undefined` if there is no catalog or the user cancels (the caller already showed what was needed). */
export async function pickProject(store: SessionStore, catalog: CatalogStore): Promise<CatalogProject | undefined> {
  if (!catalog.active) {
    const choice = await vscode.window.showInformationMessage(S.noWorkspacesFolder, S.chooseFolder);
    if (choice === S.chooseFolder) await vscode.commands.executeCommand('projectsMonitor.selectWorkspacesFolder');
    return undefined;
  }
  const groups = projectPickOrder(buildCatalogTree(store.views, catalog.projects, catalog.registry).projects);
  if (!groups.length) {
    void vscode.window.showInformationMessage(S.noProjects);
    return undefined;
  }
  const items: ProjectItem[] = groups.map((g) => ({
    label: `$(${g.top ? STATE_ICON[g.top.state][0] : g.project.remote ? 'remote' : g.open ? 'folder-opened' : 'folder'}) ${g.project.name}`,
    description: g.sessions.length
      ? projectSummary(g.sessions)
      : g.project.remote
        ? remoteLabel(g.project.remote)
        : undefined,
    detail: g.project.file,
    project: g.project,
  }));
  const picked = await vscode.window.showQuickPick(items, {
    title: S.projectPickTitle,
    placeHolder: S.projectPickPlaceholder,
    matchOnDescription: true,
  });
  return picked?.project;
}
