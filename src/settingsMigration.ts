// One-time copy of the `claudeMonitor.*` settings to `projectsMonitor.*` (D56).
//
// Only global (user) values: at the time of the rename there were no workspace values. The
// old keys stay in settings.json, so it is possible to go back. A flag in
// globalState avoids repeating the copy if a new key is later deleted on purpose.

import * as vscode from 'vscode';
import { OLD_SETTINGS_PREFIX, SETTINGS_PREFIX, settingsToMigrate } from './core/migration';
import { S } from './core/strings';

const KEY_MIGRATED = 'projectsMonitor.settingsMigrated';

export async function migrateSettings(context: vscode.ExtensionContext): Promise<void> {
  if (context.globalState.get<boolean>(KEY_MIGRATED)) return;
  const props = (context.extension.packageJSON?.contributes?.configuration?.properties ?? {}) as Record<string, unknown>;
  const oldCfg = vscode.workspace.getConfiguration(OLD_SETTINGS_PREFIX.slice(0, -1));
  const newCfg = vscode.workspace.getConfiguration(SETTINGS_PREFIX.slice(0, -1));
  const keys = settingsToMigrate(
    Object.keys(props),
    (k) => oldCfg.inspect(k)?.globalValue,
    (k) => newCfg.inspect(k)?.globalValue,
  );
  try {
    for (const k of keys) {
      await newCfg.update(k, oldCfg.inspect(k)?.globalValue, vscode.ConfigurationTarget.Global);
    }
  } catch {
    return; // settings.json unreadable or locked: retried on the next activation.
  }
  await context.globalState.update(KEY_MIGRATED, true);
  if (keys.length) void vscode.window.showInformationMessage(S.settingsMigrated(keys.length));
}
