// Extension entry point (architecture.md 7).

import * as os from 'os';
import * as vscode from 'vscode';
import { focusUri, isPriority, resolveSound, sessionFromFocusUri, togglePriority } from './core/alerts';
import { buildCatalogTree, CatalogProject, expandFolderSetting, windowTreeTarget } from './core/catalog';
import { projectForFocus } from './core/timeTracking';
import { ReportPanel } from './reportPanel';
import { migrateSettings } from './settingsMigration';
import { checkSetupCommand, updateClaudeContext } from './setupCheck';
import { CatalogStatus, CatalogStore } from './core/catalogStore';
import { focusedSinceMs, focusLostAtMs } from './core/derive';
import { LivenessMonitor } from './core/livenessMonitor';
import { formatElapsed } from './core/manualTime';
import { SnoozeStore } from './core/notify';
import { monitorPaths } from './core/paths';
import { groupByProject, normalizePath } from './core/projects';
import { SessionStore } from './core/store';
import { deleteSession } from './core/purge';
import { S, setTranslator } from './core/strings';
import { SessionRecord, SessionView } from './core/types';
import { SessionNavigator } from './focus';
import { FocusTracker } from './focusTracker';
import {
  checkHooks,
  installerPaths,
  installHooksCommand,
  offerHooksAfterClaude,
  openWalkthrough,
  refreshReporter,
  uninstallHooksCommand,
} from './hooksCommands';
import { Notifier } from './notifier';
import { pickProject, showSessionsPick } from './quickPick';
import { StatusBar } from './statusBar';
import { ManualTime } from './timerCommands';
import { FROM_TREE, Node, SessionTreeProvider } from './tree';
import { WindowProjectReveal } from './treeReveal';
import { computeCurrentWindowId, currentWorkspace, publishWindowEnv, WindowRegistry } from './windowRegistry';

const VIEW_ID = 'projectsMonitor.sessions';

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('projectsMonitor');
}

function priorityList(): string[] {
  const list = config().get<unknown>('priorityProjects', []);
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
}

function workspacesFolderSetting(): string | null {
  return expandFolderSetting(config().get<string>('workspacesFolder', ''), process.env, os.homedir());
}

/** Warning (architecture.md 9) when the configured folder does not exist or has no workspaces. */
function reportCatalogStatus(status: CatalogStatus, folder: string | null): void {
  if (!folder || (status !== 'missing' && status !== 'empty')) return;
  const text = status === 'missing' ? S.workspacesFolderMissing(folder) : S.workspacesFolderEmpty(folder);
  void Promise.resolve(vscode.window.showWarningMessage(text, S.chooseFolder)).then((choice) => {
    if (choice === S.chooseFolder) void vscode.commands.executeCommand('projectsMonitor.selectWorkspacesFolder');
  });
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  setTranslator((message, ...args) => vscode.l10n.t(message, ...args));
  const paths = monitorPaths();

  // Window identity first: the sooner the variable is published, the more sessions inherit it.
  const windowId = computeCurrentWindowId();
  publishWindowEnv(context, windowId);
  // Before reading any setting: one-time copy of claudeMonitor.* (D56).
  await migrateSettings(context);
  const registry = new WindowRegistry(paths, windowId, (err, file) => {
    const text = err.reason === 'version' ? S.windowsMapNewerVersion(file) : S.windowsMapUnreadable(file);
    void Promise.resolve(vscode.window.showWarningMessage(text, S.openFile)).then((choice) => {
      if (choice === S.openFile) void vscode.window.showTextDocument(vscode.Uri.file(file));
    });
  });
  context.subscriptions.push(registry);
  void registry.publish();

  const store = new SessionStore({
    paths,
    staleMinutes: () => config().get<number>('staleMinutes', 60),
    pollIntervalMs: () => config().get<number>('pollInterval', 2000),
    onWatchError: (err) => void vscode.window.showWarningMessage(S.sessionsDirError(err.message)),
    focusLostAtMs: () => focusLostAtMs(catalog.registry.values()),
    focusedSinceMs: () => focusedSinceMs(catalog.registry.values()),
  });
  context.subscriptions.push(store);

  const catalog = new CatalogStore({
    windowsDir: paths.windows,
    pollIntervalMs: () => config().get<number>('pollInterval', 2000),
    onStatus: reportCatalogStatus,
  });
  context.subscriptions.push(catalog);
  // D52: blocks in a window that had focus or loses it become "probably answered".
  context.subscriptions.push(catalog.onDidChangeFocus(() => store.recompute()));

  /** Display name: the catalog's if the session is associated (architecture.md 7.2). */
  const projectName = (rec: SessionRecord): string =>
    catalog.projectFor(rec)?.name ?? rec.projectName ?? S.unknownProject;

  const snoozes = new SnoozeStore(paths.snoozed);
  const navigator = new SessionNavigator(paths, windowId, (rec) => catalog.projectFor(rec)?.file ?? null);

  // This window's project per architecture.md 10.3 (catalog or Other), or `null`.
  const catalogProjects = () => (catalog.active ? catalog.projects : []);
  const currentProject = () =>
    projectForFocus(
      vscode.workspace.workspaceFile?.scheme === 'file' ? vscode.workspace.workspaceFile.fsPath : null,
      (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath),
      { projects: catalogProjects(), windows: {} },
    );

  // Manual time (D47): catalog projects and visible loose folders (architecture.md 10.3).
  const manualTime = new ManualTime({
    paths,
    currentProject,
    projectNames: () =>
      catalog.active
        ? [
            ...catalog.projects.map((p) => p.name),
            ...buildCatalogTree(store.views, catalog.projects, catalog.registry).other.map((g) => g.name),
          ]
        : groupByProject(store.views).map((g) => g.name),
    onNoProjects: () => {
      if (catalog.active) {
        void vscode.window.showInformationMessage(S.noProjects);
        return;
      }
      void Promise.resolve(vscode.window.showInformationMessage(S.noWorkspacesFolder, S.chooseFolder)).then((c) => {
        if (c === S.chooseFolder) void vscode.commands.executeCommand('projectsMonitor.selectWorkspacesFolder');
      });
    },
  });
  context.subscriptions.push(manualTime);

  // Time report (D48).
  const reportPanel = new ReportPanel({
    paths,
    catalogProjects,
    currentProject,
    views: () => store.views,
    staleMinutes: () => config().get<number>('staleMinutes', 60),
    memento: context.globalState,
  });
  context.subscriptions.push(reportPanel);

  const tree = new SessionTreeProvider(store, catalog, {
    isThisWindow: (rec) => navigator.isThisWindow(rec),
    snoozedUntil: (id) => snoozes.snoozedUntil(id),
    projectName,
    isPriority: (name) => isPriority(name, priorityList()),
    timer: (name) => {
      const r = manualTime.runningFor(name);
      return r ? { elapsed: formatElapsed(Date.now() - Date.parse(r.start)), since: new Date(r.start).toLocaleString() } : null;
    },
  });
  const treeView = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: tree });
  context.subscriptions.push(tree, treeView);
  // When the window is focused, the tree selects its project (D51).
  const reveal = new WindowProjectReveal(treeView, tree, () =>
    windowTreeTarget(
      currentWorkspace(),
      catalogProjects(),
      catalog.active
        ? buildCatalogTree(store.views, catalog.projects, catalog.registry).other
        : groupByProject(store.views),
      (rec) => navigator.isThisWindow(rec),
    ),
  );
  context.subscriptions.push(reveal);
  context.subscriptions.push(manualTime.onDidChange(() => tree.refresh()));
  // Snoozes from other windows are picked up on each refresh.
  context.subscriptions.push(store.onDidChange(() => void snoozes.load().then(() => tree.refresh())));
  const installer = installerPaths(context, paths);
  void refreshReporter(installer);

  // Walkthrough steps "Install Claude Code" and "Start a Claude Code session", and the
  // welcome view (D63). Claude Code is looked for again when extensions change and, until
  // found, on each session change (the CLI creates its files on first run). If it shows up
  // during this session and there are no hooks yet, the next step is offered.
  let claudeFound: boolean | undefined;
  const refreshClaude = () =>
    void updateClaudeContext(paths).then((found) => {
      const appeared = claudeFound === false && found;
      claudeFound = found;
      if (appeared) void offerHooksAfterClaude(installer, context);
    });
  refreshClaude();
  let hasSessions: boolean | undefined;
  context.subscriptions.push(
    vscode.extensions.onDidChange(refreshClaude),
    store.onDidChange(() => {
      if (!claudeFound) refreshClaude();
      const next = store.views.length > 0;
      if (next === hasSessions) return;
      hasSessions = next;
      void vscode.commands.executeCommand('setContext', 'projectsMonitor.hasSessions', next);
    }),
  );
  context.subscriptions.push(
    new StatusBar(store, 'projectsMonitor.openPanel', projectName, (fn) => catalog.onDidChange(fn)),
  );

  /** Accepts a tree node, a sessionId or a view. */
  const resolve = (arg: unknown): SessionView | undefined => {
    if (typeof arg === 'string') return store.views.find((v) => v.record.sessionId === arg);
    const node = arg as Node | SessionView | undefined;
    if (node && 'kind' in node && node.kind === 'session') return resolve(node.view.record.sessionId);
    if (node && 'record' in node) return resolve(node.record.sessionId);
    return undefined;
  };

  /** Project from a tree node or the path of a `.code-workspace`; with no argument, QuickPick. */
  const resolveProject = async (arg: unknown): Promise<CatalogProject | undefined> => {
    const node = arg as Node | undefined;
    if (node && typeof node === 'object' && 'kind' in node && node.kind === 'project') return node.group.project;
    if (typeof arg === 'string') {
      const key = normalizePath(arg);
      return catalog.projects.find((p) => p.key === key);
    }
    return pickProject(store, catalog);
  };

  const openFolder = (p: CatalogProject, forceNewWindow: boolean) =>
    vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(p.file), { forceNewWindow });

  const focus = async (v: SessionView) => navigator.focus(v.record);
  const snooze = async (v: SessionView) => {
    const minutes = config().get<number>('snoozeMinutes', 30);
    await snoozes.snooze(v.record.sessionId, minutes);
    tree.refresh();
    void vscode.window.showInformationMessage(S.snoozedFor(projectName(v.record), minutes));
  };

  context.subscriptions.push(
    new Notifier({
      store,
      catalog,
      snoozes,
      paths,
      registry,
      actions: { focus, snooze },
      projectName,
      isThisWindow: (rec) => navigator.isThisWindow(rec),
      alertScript: context.asAbsolutePath('scripts/alert.ps1'),
      focusUri: (id) => focusUri(vscode.env.uriScheme, context.extension.id, id),
      prioritySound: () =>
        resolveSound(expandFolderSetting(config().get<string>('prioritySound', ''), process.env, os.homedir())),
    }),
  );

  // Toast click: vscode://<extension>/focus?session=<id> (architecture.md 7.10).
  context.subscriptions.push(
    vscode.window.registerUriHandler({
      handleUri: async (uri) => {
        const id = sessionFromFocusUri(uri.path, uri.query);
        if (!id) return;
        let v = resolve(id);
        if (!v) {
          await store.reload();
          v = resolve(id);
        }
        if (v) await focus(v);
        else void vscode.window.showInformationMessage(S.sessionGone);
      },
    }),
  );

  /** Project name from a tree node (catalog, Other folder or no catalog). */
  const nodeProjectName = (arg: unknown): string | undefined => {
    const node = arg as Node | undefined;
    if (!node || typeof node !== 'object' || !('kind' in node)) return undefined;
    if (node.kind === 'project') return node.group.project.name;
    if (node.kind === 'folder') return node.group.name;
    if (node.kind === 'session') return projectName(node.view.record);
    return undefined;
  };

  /** Removes a session from the list: deletes its file (not if it was rewritten in between). */
  const dismiss = async (v: SessionView) => {
    if (!(await deleteSession(paths, v.record.sessionId, v.record.updatedAt))) {
      void vscode.window.showWarningMessage(S.dismissFailed);
    }
    await store.reload();
  };
  const clearEnded = async () => {
    const ended = store.views.filter((v) => v.state === 'ended');
    if (!ended.length) {
      void vscode.window.showInformationMessage(S.noEndedSessions);
      return;
    }
    let n = 0;
    for (const v of ended) if (await deleteSession(paths, v.record.sessionId, v.record.updatedAt)) n++;
    await store.reload();
    void vscode.window.showInformationMessage(S.clearedEnded(n));
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('projectsMonitor.refresh', () => Promise.all([store.reload(), catalog.reload()])),
    vscode.commands.registerCommand('projectsMonitor.openPanel', () => showSessionsPick(store, projectName, focus)),
    vscode.commands.registerCommand('projectsMonitor.installHooks', () => installHooksCommand(installer, context.globalState)),
    vscode.commands.registerCommand('projectsMonitor.uninstallHooks', () => uninstallHooksCommand(installer, context.globalState)),
    vscode.commands.registerCommand('projectsMonitor.checkSetup', () => checkSetupCommand(context, paths, installer)),
    vscode.commands.registerCommand('projectsMonitor.showWalkthrough', () => openWalkthrough(context.extension.id)),
    vscode.commands.registerCommand('projectsMonitor.focusSession', async (arg: unknown, from?: unknown) => {
      const v = resolve(arg);
      if (!v) return;
      await focus(v);
      if (from === FROM_TREE && !navigator.isThisWindow(v.record)) reveal.afterTreeJump();
    }),
    vscode.commands.registerCommand('projectsMonitor.snoozeSession', async (arg: unknown) => {
      const v = resolve(arg);
      if (v) await snooze(v);
    }),
    vscode.commands.registerCommand('projectsMonitor.dismissSession', async (arg: unknown) => {
      const v = resolve(arg);
      if (v) await dismiss(v);
    }),
    vscode.commands.registerCommand('projectsMonitor.clearEnded', clearEnded),
    vscode.commands.registerCommand('projectsMonitor.togglePriority', async (arg: unknown) => {
      const name = nodeProjectName(arg) ?? (await resolveProject(arg))?.name;
      if (!name) return;
      const next = togglePriority(priorityList(), name);
      await config().update('priorityProjects', next, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(
        isPriority(name, next) ? S.priorityOn(name) : S.priorityOff(name),
      );
    }),
    // Manual time (architecture.md 10.5): from a tree node, the node's project; otherwise, QuickPick.
    vscode.commands.registerCommand('projectsMonitor.startTimer', (arg: unknown) =>
      manualTime.startTimer(nodeProjectName(arg)),
    ),
    vscode.commands.registerCommand('projectsMonitor.stopTimer', (arg: unknown) =>
      manualTime.stopTimer(nodeProjectName(arg)),
    ),
    vscode.commands.registerCommand('projectsMonitor.addTimeEntry', (arg: unknown) =>
      manualTime.addTimeEntry(nodeProjectName(arg)),
    ),
    vscode.commands.registerCommand('projectsMonitor.editTimeEntries', (arg: unknown) =>
      manualTime.editTimeEntries(nodeProjectName(arg)),
    ),
    vscode.commands.registerCommand('projectsMonitor.showTimeReport', (arg: unknown) =>
      reportPanel.show(nodeProjectName(arg)),
    ),
    // The view's `…` menu: VS Code passes them the selected tree node, which is not a
    // user choice. These aliases discard it and always ask for the project (architecture.md 10.5).
    vscode.commands.registerCommand('projectsMonitor.viewMenu.startTimer', () => manualTime.startTimer()),
    vscode.commands.registerCommand('projectsMonitor.viewMenu.stopTimer', () => manualTime.stopTimer()),
    vscode.commands.registerCommand('projectsMonitor.viewMenu.addTimeEntry', () => manualTime.addTimeEntry()),
    vscode.commands.registerCommand('projectsMonitor.viewMenu.editTimeEntries', () => manualTime.editTimeEntries()),
    vscode.commands.registerCommand('projectsMonitor.viewMenu.showTimeReport', () => reportPanel.show()),
    vscode.commands.registerCommand('projectsMonitor.openProject', async (arg: unknown, from?: unknown) => {
      const p = await resolveProject(arg);
      if (!p) return;
      await navigator.openWorkspace(p.file);
      if (from === FROM_TREE && !reveal.isOwn({ kind: 'project', key: p.key })) reveal.afterTreeJump();
    }),
    vscode.commands.registerCommand('projectsMonitor.openProjectNewWindow', async (arg: unknown) => {
      const p = await resolveProject(arg);
      if (p) await openFolder(p, true);
    }),
    vscode.commands.registerCommand('projectsMonitor.openProjectHere', async (arg: unknown) => {
      const p = await resolveProject(arg);
      if (p) await openFolder(p, false);
    }),
    vscode.commands.registerCommand('projectsMonitor.revealWorkspacesFolder', async () => {
      const folder = catalog.workspacesFolder;
      if (folder && catalog.status !== 'missing') {
        await vscode.env.openExternal(vscode.Uri.file(folder));
        return;
      }
      const choice = await vscode.window.showInformationMessage(
        folder ? S.workspacesFolderMissing(folder) : S.noWorkspacesFolder,
        S.chooseFolder,
      );
      if (choice === S.chooseFolder) await vscode.commands.executeCommand('projectsMonitor.selectWorkspacesFolder');
    }),
    vscode.commands.registerCommand('projectsMonitor.selectWorkspacesFolder', async () => {
      const current = catalog.workspacesFolder;
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
        title: S.chooseFolderTitle,
        openLabel: S.chooseFolder,
        defaultUri: current && catalog.status !== 'missing' ? vscode.Uri.file(current) : undefined,
      });
      if (picked?.[0]) {
        await config().update('workspacesFolder', picked[0].fsPath, vscode.ConfigurationTarget.Global);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('projectsMonitor.staleMinutes')) store.recompute();
      if (e.affectsConfiguration('projectsMonitor.pollInterval')) {
        if (store.isPolling) store.restartPolling();
        if (catalog.isPolling) catalog.restartPolling();
      }
      if (e.affectsConfiguration('projectsMonitor.workspacesFolder')) void catalog.setFolder(workspacesFolderSetting());
      if (e.affectsConfiguration('projectsMonitor.priorityProjects')) tree.refresh();
    }),
  );

  await snoozes.load();
  await Promise.all([store.start(), catalog.start(workspacesFolderSetting()), manualTime.start()]);

  const liveness = new LivenessMonitor({
    paths,
    records: () => store.sessionRecords,
    ownWindowId: windowId,
    retentionMinutes: () => config().get<number>('retentionMinutes', 60),
    onPurged: () => void store.reload(),
    time: {
      marks: () => store.interruptionMarks,
      retentionDays: () => config().get<number>('timeRetentionDays', 400),
    },
  });
  context.subscriptions.push(liveness);
  liveness.start();

  // Focus clock (D46).
  const focusTracker = new FocusTracker({
    paths,
    windowId,
    store,
    isThisWindow: (rec) => navigator.isThisWindow(rec),
    enabled: () => config().get<boolean>('focusTracking', true),
    idleMinutes: () => config().get<number>('focusIdleMinutes', 10),
  });
  context.subscriptions.push(focusTracker);
  void focusTracker.start();

  void checkHooks(installer, context);
}

export function deactivate(): void {
  // The context.subscriptions disposables (window registry included) are released on their own.
}
