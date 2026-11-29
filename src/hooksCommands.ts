// Install hooks / Uninstall hooks commands (architecture.md 6) and the first-run offer (D63).

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { hookGroups } from './core/hooks';
import { install, installedStatus, InstallerPaths, refreshReporterIfInstalled, uninstall } from './core/installer';
import { hooksOffer } from './core/migration';
import { MonitorPaths } from './core/paths';
import { runSelfTest } from './core/selfTest';
import { SELF_TEST_TIMEOUT_MS } from './setupCheck';
import { S } from './core/strings';

/**
 * "Do not offer the hooks again" flag (globalState, D56): set by **Don't Ask
 * Again** and Uninstall hooks; cleared by Install hooks.
 */
const KEY_HOOKS_DECLINED = 'projectsMonitor.hooks.declined';
/** The first-run offer was shown (globalState, D63): it is shown only once. */
const KEY_SETUP_OFFERED = 'projectsMonitor.hooks.setupOffered';
/** Context key for the walkthrough's first step (D63). */
const CONTEXT_HOOKS_INSTALLED = 'projectsMonitor.hooksInstalled';
export const WALKTHROUGH_ID = 'projectsMonitor.setup';

export function installerPaths(context: vscode.ExtensionContext, paths: MonitorPaths): InstallerPaths {
  return {
    settings: paths.claudeSettings,
    bundledReporter: context.asAbsolutePath('scripts/reporter.ps1'),
    reporter: paths.reporter,
  };
}

/** Keeps `projectsMonitor.hooksInstalled` in sync with settings.json (current or outdated). */
export async function updateHooksContext(p: InstallerPaths): Promise<void> {
  const status = await installedStatus(p);
  await vscode.commands.executeCommand('setContext', CONTEXT_HOOKS_INSTALLED, status !== 'none');
}

export async function installHooksCommand(p: InstallerPaths, memento: vscode.Memento): Promise<void> {
  // D63: the consent says what is touched and how to undo it.
  const detail = S.installDetail(Object.keys(hookGroups(p.reporter)).length, p.settings, p.reporter, path.dirname(p.reporter));
  const ok = await vscode.window.showInformationMessage(S.installConfirm(p.settings), { modal: true, detail }, S.install);
  if (ok !== S.install) return;
  try {
    const r = await install(p);
    await memento.update(KEY_HOOKS_DECLINED, undefined);
    void vscode.window.showInformationMessage(r.changed || r.reporterCopied ? S.installed(r.backup) : S.alreadyInstalled);
  } catch (err) {
    void vscode.window.showErrorMessage(S.installFailed((err as Error).message));
    return;
  } finally {
    void updateHooksContext(p);
  }
  void verifyReporter(p);
}

/** D61: after installing, run the reporter once as the hook would; only a failure is shown. */
export async function verifyReporter(p: InstallerPaths): Promise<void> {
  const r = await runSelfTest(p.reporter, { timeoutMs: SELF_TEST_TIMEOUT_MS });
  if (r.ok) return;
  const choice = await vscode.window.showWarningMessage(S.selfTestFailed(r.reason, r.detail, SELF_TEST_TIMEOUT_MS / 1000), S.checkSetup);
  if (choice === S.checkSetup) void vscode.commands.executeCommand('projectsMonitor.checkSetup');
}

export async function uninstallHooksCommand(p: InstallerPaths, memento: vscode.Memento): Promise<void> {
  const ok = await vscode.window.showWarningMessage(S.uninstallConfirm(p.settings), { modal: true }, S.uninstall);
  if (ok !== S.uninstall) return;
  try {
    const r = await uninstall(p);
    await memento.update(KEY_HOOKS_DECLINED, true);
    void vscode.window.showInformationMessage(r.changed ? S.uninstalled(r.backup) : S.notInstalled);
  } catch (err) {
    void vscode.window.showErrorMessage(S.installFailed((err as Error).message));
  } finally {
    void updateHooksContext(p);
  }
}

export function openWalkthrough(extensionId: string): Thenable<unknown> {
  return vscode.commands.executeCommand('workbench.action.openWalkthrough', `${extensionId}#${WALKTHROUGH_ID}`, false);
}

/**
 * On activation: if our hooks are from an older version (new events missing or a
 * matcher changed), offer to update them; if they are missing but the reporter copy exists
 * (removed by the old extension's `vscode:uninstall` when it was renamed, D56, or by someone
 * by hand), offer to reinstall them; if they were never installed, offer the setup once (D63).
 * Only the focused window asks, so the prompt is not repeated in every window. Unlike the
 * reporter (D25), settings.json is not touched without confirmation.
 */
export async function checkHooks(p: InstallerPaths, context: vscode.ExtensionContext): Promise<void> {
  const memento = context.globalState;
  void updateHooksContext(p);
  if (!vscode.window.state.focused) return;
  const declined = memento.get<boolean>(KEY_HOOKS_DECLINED, false);
  const offered = memento.get<boolean>(KEY_SETUP_OFFERED, false);
  const offer = hooksOffer(await installedStatus(p), fs.existsSync(p.reporter), declined, offered);
  if (!offer) return;

  if (offer === 'setup') {
    await memento.update(KEY_SETUP_OFFERED, true);
    const choice = await vscode.window.showInformationMessage(S.setupOffer, S.installHooksEllipsis, S.showWalkthrough);
    if (choice === S.installHooksEllipsis) await installHooksCommand(p, memento);
    else if (choice === S.showWalkthrough) void openWalkthrough(context.extension.id);
    return;
  }

  const choice =
    offer === 'update'
      ? await vscode.window.showInformationMessage(S.hooksOutdated(p.settings), S.updateHooks)
      : await vscode.window.showWarningMessage(S.hooksMissing(p.settings), S.reinstallHooks, S.dontAskAgain);
  if (choice === S.dontAskAgain) {
    await memento.update(KEY_HOOKS_DECLINED, true);
    return;
  }
  if (choice !== S.updateHooks && choice !== S.reinstallHooks) return;
  try {
    const r = await install(p);
    void vscode.window.showInformationMessage(S.installed(r.backup));
  } catch (err) {
    void vscode.window.showErrorMessage(S.installFailed((err as Error).message));
    return;
  } finally {
    void updateHooksContext(p);
  }
  void verifyReporter(p);
}

/**
 * D63: Claude Code was just installed (it was not there when this window started). If there
 * are no hooks yet, the focused window offers the next step, so the user does not have to
 * find the way back to the walkthrough.
 */
export async function offerHooksAfterClaude(p: InstallerPaths, context: vscode.ExtensionContext): Promise<void> {
  if (!vscode.window.state.focused) return;
  if (context.globalState.get<boolean>(KEY_HOOKS_DECLINED, false)) return;
  if ((await installedStatus(p)) !== 'none') return;
  const choice = await vscode.window.showInformationMessage(S.claudeCodeDetected, S.installHooksEllipsis, S.showWalkthrough);
  if (choice === S.installHooksEllipsis) await installHooksCommand(p, context.globalState);
  else if (choice === S.showWalkthrough) void openWalkthrough(context.extension.id);
}

/** D25: on activation, update the copied reporter if the extension ships a different one. */
export async function refreshReporter(p: InstallerPaths): Promise<void> {
  try {
    await refreshReporterIfInstalled(p);
  } catch {
    // No permissions or locked: retried on the next activation.
  }
}
