// Hook installer (architecture.md 6): backup, validation and atomic write.

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomic } from './atomic';
import {
  hooksInstalled,
  HooksStatus,
  hooksStatus,
  installHooks,
  InvalidSettingsError,
  MergeResult,
  uninstallHooks,
} from './hooks';

export interface InstallerPaths {
  /** `%USERPROFILE%\.claude\settings.json` */
  settings: string;
  /** Reporter bundled with the extension. */
  bundledReporter: string;
  /** Installed copy: `%USERPROFILE%\.claude\projects-monitor\reporter.ps1`. */
  reporter: string;
}

export interface InstallResult {
  changed: boolean;
  backup: string | null;
  reporterCopied: boolean;
}

async function readSettings(file: string): Promise<{ settings: Record<string, unknown>; existed: boolean }> {
  let text: string;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { settings: {}, existed: false };
    throw err;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.trim()) return { settings: {}, existed: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new InvalidSettingsError(`settings.json is not valid JSON (${(err as Error).message})`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidSettingsError('settings.json is not a JSON object');
  }
  return { settings: parsed as Record<string, unknown>, existed: true };
}

function timestamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function applySettings(file: string, existed: boolean, result: MergeResult, now: Date): Promise<string | null> {
  if (!result.changed) return null;
  const json = JSON.stringify(result.settings, null, 2) + '\n';
  JSON.parse(json); // architecture.md 6, item 5: validate before writing.
  let backup: string | null = null;
  if (existed) {
    backup = `${file}.bak-${timestamp(now)}`;
    await fs.promises.copyFile(file, backup);
  }
  await writeFileAtomic(file, json);
  return backup;
}

async function fileHash(file: string): Promise<string | null> {
  try {
    return createHash('sha256').update(await fs.promises.readFile(file)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Copies the reporter if missing or different. Returns whether it copied. It copies the
 * content, not the file: `copyFile` would also copy the `Zone.Identifier` stream of a `.vsix`
 * downloaded with a browser, and a `RemoteSigned` Execution Policy set by Group Policy would then
 * block the script (D61).
 */
export async function copyReporter(p: InstallerPaths): Promise<boolean> {
  const [src, dst] = await Promise.all([fileHash(p.bundledReporter), fileHash(p.reporter)]);
  if (src === null) throw new Error(`Bundled reporter not found: ${p.bundledReporter}`);
  if (src === dst) return false;
  await fs.promises.mkdir(path.dirname(p.reporter), { recursive: true });
  const tmp = `${p.reporter}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, await fs.promises.readFile(p.bundledReporter));
  await fs.promises.rename(tmp, p.reporter);
  return true;
}

/** D25: if the hooks are installed (the copy exists) and the reporter differs, it is updated. */
export async function refreshReporterIfInstalled(p: InstallerPaths): Promise<boolean> {
  if (!fs.existsSync(p.reporter)) return false;
  return copyReporter(p);
}

export async function install(p: InstallerPaths, now = new Date()): Promise<InstallResult> {
  // Read and validate first: if settings.json is broken, nothing is touched.
  const { settings, existed } = await readSettings(p.settings);
  const merged = installHooks(settings, p.reporter);
  const reporterCopied = await copyReporter(p);
  const backup = await applySettings(p.settings, existed, merged, now);
  return { changed: merged.changed, backup, reporterCopied };
}

export async function uninstall(p: InstallerPaths, now = new Date()): Promise<InstallResult> {
  const { settings, existed } = await readSettings(p.settings);
  const merged = uninstallHooks(settings, p.reporter);
  const backup = await applySettings(p.settings, existed, merged, now);
  // The reporter and the sessions are left: they are harmless without hooks (architecture.md 6, item 8).
  return { changed: merged.changed, backup, reporterCopied: false };
}

/** State of the hooks in settings.json; `none` if it cannot be read. */
export async function installedStatus(p: InstallerPaths): Promise<HooksStatus> {
  try {
    return hooksStatus((await readSettings(p.settings)).settings, p.reporter);
  } catch {
    return 'none';
  }
}

export interface SettingsInfo {
  exists: boolean;
  /** Why it could not be read or parsed, or null. */
  error: string | null;
  status: HooksStatus;
  /** Claude Code's `disableAllHooks`: with `true` no hook runs, ours included. */
  disableAllHooks: boolean;
}

/** What Check Setup needs from settings.json (D62). Never throws. */
export async function settingsInfo(p: InstallerPaths): Promise<SettingsInfo> {
  try {
    const { settings, existed } = await readSettings(p.settings);
    return {
      exists: existed,
      error: null,
      status: hooksStatus(settings, p.reporter),
      disableAllHooks: settings.disableAllHooks === true,
    };
  } catch (err) {
    return { exists: fs.existsSync(p.settings), error: (err as Error).message, status: 'none', disableAllHooks: false };
  }
}

export interface ReporterInfo {
  exists: boolean;
  /** The installed copy is the one this version ships (D25). */
  matchesBundled: boolean;
}

export async function reporterInfo(p: InstallerPaths): Promise<ReporterInfo> {
  const [src, dst] = await Promise.all([fileHash(p.bundledReporter), fileHash(p.reporter)]);
  return { exists: dst !== null, matchesBundled: dst !== null && src === dst };
}

export async function isInstalled(p: InstallerPaths): Promise<boolean> {
  try {
    return hooksInstalled((await readSettings(p.settings)).settings, p.reporter);
  } catch {
    return false;
  }
}
