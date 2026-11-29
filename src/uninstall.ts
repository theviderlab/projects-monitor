// `vscode:uninstall` script (architecture.md 6, item 9). VS Code runs it with Node, outside
// the extension host (no `vscode`), when the extension is fully uninstalled (after
// restarting VS Code). Removes only our hook groups from settings.json, with a backup;
// the reporter, the sessions and the state stay, harmless. Never fails with an error: if it
// cannot, the reporter stays installed and keeps writing files nobody reads.

import * as path from 'path';
import { uninstall } from './core/installer';
import { monitorPaths } from './core/paths';

async function main(): Promise<void> {
  const paths = monitorPaths();
  try {
    await uninstall({
      settings: paths.claudeSettings,
      reporter: paths.reporter,
      bundledReporter: path.join(__dirname, '..', '..', 'scripts', 'reporter.ps1'), // not used when uninstalling
    });
  } catch {
    // settings.json unreadable or locked: there is no one to tell.
  }
}

void main();
