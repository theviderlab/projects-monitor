// Check Setup command (D62): collects the facts, writes the report to an output channel and shows it.

import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { diagnose, findClaudeCode, formatReport, lastSessionEventMs, queryPowerShell, SetupFacts } from './core/diagnostics';
import { InstallerPaths, reporterInfo, settingsInfo } from './core/installer';
import { MonitorPaths } from './core/paths';
import { runSelfTest } from './core/selfTest';
import { S } from './core/strings';

export const SELF_TEST_TIMEOUT_MS = 30_000;
const CLAUDE_CODE_EXTENSION = 'anthropic.claude-code';

let channel: vscode.OutputChannel | undefined;

async function collect(context: vscode.ExtensionContext, paths: MonitorPaths, p: InstallerPaths): Promise<SetupFacts> {
  const claudeDir = path.dirname(paths.claudeSettings);
  const [settings, reporter, powershell, lastEventMs, marker] = await Promise.all([
    settingsInfo(p),
    reporterInfo(p),
    queryPowerShell(),
    lastSessionEventMs(paths.sessions),
    findClaudeCode(os.homedir(), claudeDir),
  ]);
  const selfTest = reporter.exists ? await runSelfTest(p.reporter, { timeoutMs: SELF_TEST_TIMEOUT_MS }) : null;
  const claudeExt = vscode.extensions.getExtension(CLAUDE_CODE_EXTENSION);
  return {
    extensionVersion: String(context.extension.packageJSON?.version ?? '?'),
    vscodeVersion: vscode.version,
    osRelease: os.release(),
    arch: process.arch,
    home: os.homedir(),
    dataDir: paths.root,
    claude: {
      marker,
      extensionVersion: claudeExt ? String(claudeExt.packageJSON?.version ?? '?') : null,
    },
    settingsPath: p.settings,
    settings,
    reporterPath: p.reporter,
    reporter,
    powershell,
    selfTest,
    selfTestTimeoutSeconds: SELF_TEST_TIMEOUT_MS / 1000,
    lastEventMs,
    nowMs: Date.now(),
  };
}

/**
 * D63: `projectsMonitor.claudeCodeFound` completes the walkthrough's first step and
 * `projectsMonitor.claudeCodeMissing` shows the welcome view's install link. Two keys, so that
 * before activation (both undefined) neither the step looks done nor the link shows up.
 * Returns whether Claude Code was found.
 */
export async function updateClaudeContext(paths: MonitorPaths): Promise<boolean> {
  const found =
    vscode.extensions.getExtension(CLAUDE_CODE_EXTENSION) !== undefined ||
    (await findClaudeCode(os.homedir(), path.dirname(paths.claudeSettings))) !== null;
  await vscode.commands.executeCommand('setContext', 'projectsMonitor.claudeCodeFound', found);
  await vscode.commands.executeCommand('setContext', 'projectsMonitor.claudeCodeMissing', !found);
  return found;
}

export async function checkSetupCommand(context: vscode.ExtensionContext, paths: MonitorPaths, p: InstallerPaths): Promise<void> {
  const facts = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: S.checkingSetup },
    () => collect(context, paths, p),
  );
  if (!channel) {
    channel = vscode.window.createOutputChannel(S.setupOutputName);
    context.subscriptions.push(channel);
  }
  channel.clear();
  channel.append(formatReport(facts, diagnose(facts)));
  channel.show(true);
}
