// Migration for the Claude Monitor → Projects Monitor rename (D56). No `vscode` (D26).
//
// Changing the `name` installs a new extension: the `claudeMonitor.*` settings are copied
// once to `projectsMonitor.*`, and the hooks deleted by the old extension's `vscode:uninstall`
// are offered again.

import { HooksStatus } from './hooks';

export const OLD_SETTINGS_PREFIX = 'claudeMonitor.';
export const SETTINGS_PREFIX = 'projectsMonitor.';

/**
 * Keys (without prefix) to copy: those with a global value under the old name and not under
 * the new one. `keys` are the contributed keys, with or without the new prefix.
 */
export function settingsToMigrate(
  keys: readonly string[],
  oldGlobal: (key: string) => unknown,
  newGlobal: (key: string) => unknown,
): string[] {
  const out: string[] = [];
  for (const full of keys) {
    const key = full.startsWith(SETTINGS_PREFIX) ? full.slice(SETTINGS_PREFIX.length) : full;
    if (oldGlobal(key) !== undefined && newGlobal(key) === undefined) out.push(key);
  }
  return out;
}

export type HooksOffer = 'update' | 'reinstall' | 'setup' | null;

/**
 * What to offer on activation. `update`: hooks from an older version. `reinstall`: there are no
 * hooks of ours but the reporter copy exists (there was an install: the old extension's
 * `vscode:uninstall` or someone by hand removed them), unless the user removed them with the
 * command or asked not to be asked again. `setup` (D63): never installed (no hooks and no
 * reporter copy), offered once; after that the welcome view and the walkthrough remain.
 */
export function hooksOffer(status: HooksStatus, reporterExists: boolean, declined: boolean, setupOffered = false): HooksOffer {
  if (status === 'outdated') return 'update';
  if (status !== 'none' || declined) return null;
  if (reporterExists) return 'reinstall';
  return setupOffered ? null : 'setup';
}
