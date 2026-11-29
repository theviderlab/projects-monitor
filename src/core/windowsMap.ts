// time\windows.json (D45): `windowId` → workspace, persistent.
//
// The window registry (D20) is deleted when the window closes; this mapping is never purged,
// so old hours are attributed the same as a live session (step 1 of architecture.md 7.2).

import * as fs from 'fs';
import { writeFileAtomic } from './atomic';
import { withFileLock } from './fileLock';

export interface WindowMapping {
  /** `.code-workspace`; `null` if the window opened a loose folder or an `untitled:` workspace. */
  workspaceFile: string | null;
  folders: string[];
  updatedAt: string;
}

export interface WindowsMap {
  version: 1;
  windows: Record<string, WindowMapping>;
}

const stringOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** Tolerant reading: invalid entries are discarded; an unreadable file is an empty map. */
export function parseWindowsMap(text: string): WindowsMap {
  const out: WindowsMap = { version: 1, windows: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return out;
  }
  const windows = (raw as { windows?: unknown } | null)?.windows;
  if (!windows || typeof windows !== 'object' || Array.isArray(windows)) return out;
  for (const [id, e] of Object.entries(windows as Record<string, unknown>)) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    const o = e as Record<string, unknown>;
    out.windows[id] = {
      workspaceFile: stringOrNull(o.workspaceFile),
      folders: Array.isArray(o.folders) ? o.folders.filter((f): f is string => typeof f === 'string') : [],
      updatedAt: typeof o.updatedAt === 'string' ? o.updatedAt : '',
    };
  }
  return out;
}

export async function readWindowsMap(file: string): Promise<WindowsMap> {
  try {
    return parseWindowsMap(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return { version: 1, windows: {} };
  }
}

function sameMapping(a: WindowMapping | undefined, b: Omit<WindowMapping, 'updatedAt'>): boolean {
  return (
    !!a &&
    a.workspaceFile === b.workspaceFile &&
    a.folders.length === b.folders.length &&
    a.folders.every((f, i) => f === b.folders[i])
  );
}

/**
 * windows.json exists but cannot be interpreted (or is from a later version, architecture.md 4.4): it is
 * not rewritten, because the mappings of the other windows, which are never purged, would be lost.
 */
export class WindowsMapFileError extends Error {
  constructor(readonly reason: 'unreadable' | 'version') {
    super(reason === 'version' ? 'windows.json has a newer version' : 'windows.json is not valid JSON');
  }
}

/**
 * Reading in order to rewrite: returns the object as is (with entries or keys it does not
 * understand, which are kept) or throws `WindowsMapFileError`. A missing file is empty.
 */
async function readRawForWrite(file: string): Promise<{ text: string; raw: Record<string, unknown> }> {
  let text: string;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { text: '', raw: { version: 1, windows: {} } };
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    throw new WindowsMapFileError('unreadable');
  }
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(raw)) throw new WindowsMapFileError('unreadable');
  if (typeof raw.version === 'number' && raw.version > 1) throw new WindowsMapFileError('version');
  if (raw.windows === undefined) raw.windows = {};
  if (!isObject(raw.windows)) throw new WindowsMapFileError('unreadable');
  return { text, raw };
}

/**
 * Adds or updates a window's entry. If it was already the same, it does not write. Re-read and
 * write happen inside `windows.lock` (fileLock.ts): without a lock, a window that read earlier
 * could overwrite the entry another one had just confirmed. If the lock is still busy, throws
 * `FileLockBusyError`; if the file is unreadable, `WindowsMapFileError` and it is left alone. In
 * both cases the caller retries on the next registration.
 */
export async function recordWindow(
  file: string,
  lockFile: string,
  windowId: string,
  mapping: Omit<WindowMapping, 'updatedAt'>,
  nowIso: () => string = () => new Date().toISOString(),
): Promise<void> {
  await withFileLock(lockFile, async () => {
    const { text, raw } = await readRawForWrite(file);
    if (text && sameMapping(parseWindowsMap(text).windows[windowId], mapping)) return;
    raw.version = 1;
    (raw.windows as Record<string, unknown>)[windowId] = {
      workspaceFile: mapping.workspaceFile,
      folders: [...mapping.folders],
      updatedAt: nowIso(),
    };
    await writeFileAtomic(file, JSON.stringify(raw, null, 2));
  });
}
