// Navigation between windows (architecture.md 8): pure decisions + launching `code`.

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { containsPath, normalizePath } from './projects';
import { SessionRecord } from './types';

export interface RegistryEntry {
  windowId: string;
  pid: number | null;
  workspaceFile: string | null;
  folders: string[];
  /** Window focus (architecture.md 7.10). Missing in entries from older versions. */
  focused?: boolean;
  /** Last focus change, in ms since epoch. */
  focusChangedAtMs?: number;
  /** Last time the window lost focus, in ms (D52). Missing if it never lost it. */
  focusLostAtMs?: number;
}

const WINDOW_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function parseRegistryEntry(windowId: string, text: string): RegistryEntry | null {
  try {
    const o = JSON.parse(text);
    const entry: RegistryEntry = {
      windowId,
      pid: Number.isInteger(o?.pid) ? o.pid : null,
      workspaceFile: typeof o?.workspaceFile === 'string' && o.workspaceFile ? o.workspaceFile : null,
      folders: Array.isArray(o?.folders) ? o.folders.filter((f: unknown) => typeof f === 'string' && f) : [],
    };
    if (typeof o?.focused === 'boolean') entry.focused = o.focused;
    const changed = typeof o?.focusChangedAt === 'string' ? Date.parse(o.focusChangedAt) : NaN;
    if (!Number.isNaN(changed)) entry.focusChangedAtMs = changed;
    const lost = typeof o?.focusLostAt === 'string' ? Date.parse(o.focusLostAt) : NaN;
    if (!Number.isNaN(lost)) entry.focusLostAtMs = lost;
    return entry;
  } catch {
    return null;
  }
}

export async function readRegistryEntry(windowsDir: string, windowId: string): Promise<RegistryEntry | null> {
  if (!WINDOW_ID.test(windowId)) return null;
  try {
    return parseRegistryEntry(windowId, await fs.promises.readFile(path.join(windowsDir, `${windowId}.json`), 'utf8'));
  } catch {
    return null;
  }
}

/** The whole registry (architecture.md 7.2: association and `folder-opened` icon). Unreadable entries are skipped. */
export async function readRegistry(windowsDir: string): Promise<RegistryEntry[]> {
  let names: string[];
  try {
    names = await fs.promises.readdir(windowsDir);
  } catch {
    return [];
  }
  const out: RegistryEntry[] = [];
  for (const name of names.sort()) {
    if (!name.toLowerCase().endsWith('.json')) continue;
    const entry = await readRegistryEntry(windowsDir, name.slice(0, -'.json'.length));
    if (entry) out.push(entry);
  }
  return out;
}

/** Is `dir` one of the folders or inside one of them? */
export function isInFolders(dir: string, folders: readonly string[]): boolean {
  const d = normalizePath(dir);
  return folders.some((f) => containsPath(normalizePath(f), d));
}

export interface ThisWindowInput {
  windowId: string;
  extensionHostPid: number;
  folders: readonly string[];
}

/** Step 1 of architecture.md 8: does the session run in this window? */
export function isSessionInThisWindow(rec: SessionRecord, w: ThisWindowInput): boolean {
  const h = rec.host;
  if (h.windowId) return h.windowId === w.windowId;
  if (h.parentPid !== null && h.parentPid === w.extensionHostPid) return true;
  return rec.projectDir !== null && isInFolders(rec.projectDir, w.folders);
}

export type Target = { path: string; source: 'registry' | 'catalog' | 'projectDir' };

/**
 * Step 2 of architecture.md 8: target, from most to least exact: the session's live window, the
 * associated project's `.code-workspace` (architecture.md 7.2) and, last, `projectDir`.
 */
export function chooseTarget(
  rec: SessionRecord,
  entry: RegistryEntry | null,
  entryAlive: boolean,
  catalogFile: string | null = null,
): Target | null {
  if (entry && entryAlive) {
    const p = entry.workspaceFile ?? entry.folders[0];
    if (p) return { path: p, source: 'registry' };
  }
  if (catalogFile) return { path: catalogFile, source: 'catalog' };
  return rec.projectDir ? { path: rec.projectDir, source: 'projectDir' } : null;
}

/** D24: `code.cmd` next to the installation; `null` if not found (the PATH will be used). */
export function findCodeCli(appRoot: string, execPath: string, exists: (p: string) => boolean = fs.existsSync): string | null {
  const dirs = [
    path.join(appRoot, '..', '..', '..', 'bin'), // <install>\<commit>\resources\app
    path.join(appRoot, '..', '..', 'bin'), // <install>\resources\app
    path.join(path.dirname(execPath), 'bin'),
  ];
  for (const d of dirs) {
    for (const name of ['code.cmd', 'code-insiders.cmd']) {
      const p = path.resolve(d, name);
      if (exists(p)) return p;
    }
  }
  return null;
}

/**
 * Step 3 of architecture.md 8: `code <target>` (without `-r`). `.cmd` files can only be launched through
 * `cmd.exe`; the command line is built by hand with quotes and `/s` so they are not reinterpreted.
 */
export function runCode(cli: string | null, target: string, timeoutMs = 8000): Promise<void> {
  const exe = cli ? `"${cli}"` : 'code';
  const line = `"${exe} "${target}""`;
  return new Promise((resolve, reject) => {
    execFile(
      'cmd.exe',
      ['/d', '/s', '/c', line],
      { windowsHide: true, timeout: timeoutMs, windowsVerbatimArguments: true },
      (err) => (err ? reject(err) : resolve()),
    );
  });
}
