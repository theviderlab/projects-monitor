// Project catalog (D19): reading the folder of `.code-workspace` files, a minimal JSONC
// parser, session → project association and building the tree (D29, D30).
// No `vscode`.

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { mostUrgent, sortByUrgency, URGENCY } from './derive';
import type { RegistryEntry } from './navigation';
import { containsPath, groupByProject, normalizePath, ProjectGroup } from './projects';
import { SessionRecord, SessionView } from './types';

export const WORKSPACE_EXT = '.code-workspace';

export interface CatalogProject {
  /** File name without extension. */
  name: string;
  /** Path of the `.code-workspace`. */
  file: string;
  /** Normalized `file` (key). */
  key: string;
  /** Folders already resolved to absolute paths. */
  folders: string[];
  /** Normalized `folders`, in the same order. */
  folderKeys: string[];
  /** Reason if the file could not be read or parsed (architecture.md 7.2: listed anyway, without folders). */
  error: string | null;
  /**
   * The file's `remoteAuthority` (D38), e.g. `wsl+Ubuntu-24.04`. VS Code opens the
   * workspace on that machine; its folders are not Windows paths and are not associated.
   */
  remote: string | null;
  /** Folders of a remote workspace, as written (display only). */
  remoteFolders: string[];
}

/** `wsl+Ubuntu-24.04` → `WSL: Ubuntu-24.04`, `ssh-remote+host` → `SSH: host`; anything else, as is. */
export function remoteLabel(authority: string): string {
  const plus = authority.indexOf('+');
  if (plus < 0) return authority;
  const kind = authority.slice(0, plus).toLowerCase();
  let rest = authority.slice(plus + 1);
  try {
    rest = decodeURIComponent(rest);
  } catch {
    // Shown without decoding.
  }
  const name = kind === 'wsl' ? 'WSL' : kind === 'ssh-remote' ? 'SSH' : kind === 'dev-container' ? 'Dev Container' : kind;
  return `${name}: ${rest}`;
}

/** `vscode-remote://wsl%2Bubuntu/home/x` → `/home/x`; if it cannot be parsed, the URI as is. */
function remoteUriPath(uri: string): string {
  try {
    return decodeURIComponent(new URL(uri).pathname) || uri;
  } catch {
    return uri;
  }
}

/**
 * Strips comments (`//`, `/* *\/`) and trailing commas, respecting strings. Good enough
 * for the `.code-workspace` files VS Code writes (architecture.md 7.2: no dependencies).
 */
export function stripJsonc(text: string): string {
  let out = '';
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n' && text[i] !== '\r') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      out += ' ';
      continue;
    }
    if (c === '}' || c === ']') {
      // `out` never ends inside a string: a comma before whitespace is trailing.
      let k = out.length - 1;
      while (k >= 0 && /\s/.test(out[k])) k--;
      if (k >= 0 && out[k] === ',') out = out.slice(0, k) + out.slice(k + 1);
    }
    out += c;
    i++;
  }
  return out;
}

export interface ParsedWorkspace {
  folders: string[];
  error: string | null;
  remote: string | null;
  remoteFolders: string[];
}

/**
 * `folders[].path` (relative to the file's folder) and `folders[].uri` with `file:`.
 * With `remoteAuthority` (D38), the folders go to `remoteFolders` and `folders` stays empty.
 */
export function parseWorkspaceFolders(text: string, wsFile: string): ParsedWorkspace {
  const fail = (error: string): ParsedWorkspace => ({ folders: [], error, remote: null, remoteFolders: [] });
  let o: unknown;
  try {
    o = JSON.parse(stripJsonc(text));
  } catch (err) {
    return fail((err as Error).message);
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return fail('Not a JSON object');
  const list = (o as { folders?: unknown }).folders;
  const rawRemote = (o as { remoteAuthority?: unknown }).remoteAuthority;
  const remote = typeof rawRemote === 'string' && rawRemote.trim() ? rawRemote.trim() : null;
  const base = path.win32.dirname(wsFile);
  const folders: string[] = [];
  const remoteFolders: string[] = [];
  for (const f of Array.isArray(list) ? list : []) {
    const p = (f as { path?: unknown })?.path;
    const uri = (f as { uri?: unknown })?.uri;
    if (remote) {
      if (typeof uri === 'string' && uri.trim()) remoteFolders.push(remoteUriPath(uri));
      else if (typeof p === 'string' && p.trim()) remoteFolders.push(p);
      continue;
    }
    if (typeof p === 'string' && p.trim()) {
      folders.push(path.win32.resolve(base, p));
    } else if (typeof uri === 'string' && /^file:/i.test(uri)) {
      try {
        folders.push(path.win32.normalize(fileURLToPath(uri)));
      } catch {
        // Invalid URI: ignored.
      }
    }
  }
  return { folders, error: null, remote, remoteFolders };
}

export function makeProject(file: string, text: string | null, readError: string | null = null): CatalogProject {
  const parsed: ParsedWorkspace =
    text === null
      ? { folders: [], error: readError ?? 'Unreadable', remote: null, remoteFolders: [] }
      : parseWorkspaceFolders(text, file);
  return {
    name: path.win32.basename(file).slice(0, -WORKSPACE_EXT.length) || path.win32.basename(file),
    file,
    key: normalizePath(file),
    folders: parsed.folders,
    folderKeys: parsed.folders.map(normalizePath),
    error: parsed.error,
    remote: parsed.remote,
    remoteFolders: parsed.remoteFolders,
  };
}

export function compareProjects(a: CatalogProject, b: CatalogProject): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.key.localeCompare(b.key);
}

/** First level of the folder, not recursive. `null` if the folder does not exist or cannot be read. */
export async function readCatalog(dir: string): Promise<CatalogProject[] | null> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const files = entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(WORKSPACE_EXT))
    .map((e) => path.win32.join(dir, e.name));
  const projects = await Promise.all(
    files.map(async (f) => {
      try {
        return makeProject(f, await fs.promises.readFile(f, 'utf8'));
      } catch (err) {
        return makeProject(f, null, (err as Error).message);
      }
    }),
  );
  return projects.sort(compareProjects);
}

/** `~` and `%VAR%`. `null` if the setting is empty. */
export function expandFolderSetting(raw: string, env: NodeJS.ProcessEnv, home: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  s = s.replace(/%([^%]+)%/g, (m, name: string) => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    return key !== undefined && env[key] !== undefined ? env[key]! : m;
  });
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) s = home + s.slice(1);
  return path.win32.resolve(s);
}

/**
 * Session → project association (architecture.md 7.2): 1) the session's window per the
 * registry, if its `workspaceFile` is in the catalog; 2) the most specific folder containing
 * `projectDir` (on a tie, the first by name: `projects` comes sorted); 3) `null`.
 */
export function associate(
  rec: SessionRecord,
  projects: readonly CatalogProject[],
  registry: ReadonlyMap<string, RegistryEntry>,
): CatalogProject | null {
  const wsFile = rec.host.windowId ? registry.get(rec.host.windowId)?.workspaceFile : null;
  if (wsFile) {
    const p = projectForWorkspaceFile(wsFile, projects);
    if (p) return p;
  }
  return rec.projectDir ? projectForFolder(rec.projectDir, projects) : null;
}

/** Catalog project whose most specific folder contains `dir` (architecture.md 7.2, step 2). */
export function projectForFolder(dirPath: string, projects: readonly CatalogProject[]): CatalogProject | null {
  const dir = normalizePath(dirPath);
  let best: CatalogProject | null = null;
  let bestLen = -1;
  for (const p of projects) {
    for (const f of p.folderKeys) {
      if (f.length > bestLen && containsPath(f, dir)) {
        best = p;
        bestLen = f.length;
      }
    }
  }
  return best;
}

/** Catalog project with this `.code-workspace`. */
export function projectForWorkspaceFile(file: string, projects: readonly CatalogProject[]): CatalogProject | null {
  const key = normalizePath(file);
  return projects.find((x) => x.key === key) ?? null;
}

/** Does any window in the registry have this workspace open? */
export function isProjectOpen(project: CatalogProject, registry: Iterable<RegistryEntry>): boolean {
  for (const e of registry) if (e.workspaceFile && normalizePath(e.workspaceFile) === project.key) return true;
  return false;
}

export interface CatalogGroup {
  project: CatalogProject;
  /** By urgency; empty if none is current (D30). */
  sessions: SessionView[];
  top: SessionView | null;
  open: boolean;
}

export interface CatalogTree {
  /** All projects, in catalog order (stable alphabetical, architecture.md 7.3). */
  projects: CatalogGroup[];
  /** Other group by `projectDir` (D29); only folders with current sessions. */
  other: ProjectGroup[];
}

export function buildCatalogTree(
  views: readonly SessionView[],
  projects: readonly CatalogProject[],
  registry: ReadonlyMap<string, RegistryEntry>,
): CatalogTree {
  const byKey = new Map<string, SessionView[]>(projects.map((p) => [p.key, []]));
  const other: SessionView[] = [];
  for (const v of views) {
    const p = associate(v.record, projects, registry);
    if (p) byKey.get(p.key)!.push(v);
    else other.push(v);
  }
  const entries = [...registry.values()];
  return {
    projects: projects.map((project) => {
      const all = byKey.get(project.key)!;
      const top = mostUrgent(all);
      return { project, sessions: top ? sortByUrgency(all) : [], top, open: isProjectOpen(project, entries) };
    }),
    other: groupByProject(other),
  };
}

/** `openProject` QuickPick (architecture.md 7.5): first those that need you or failed, by urgency; then alphabetical. */
export function projectPickOrder(groups: readonly CatalogGroup[]): CatalogGroup[] {
  const urgent = (g: CatalogGroup) => (g.top && URGENCY[g.top.state] <= URGENCY.stale ? URGENCY[g.top.state] : 99);
  return groups
    .map((g, i) => ({ g, i }))
    .sort((a, b) => urgent(a.g) - urgent(b.g) || a.i - b.i)
    .map((x) => x.g);
}

/** Tree node that corresponds to a window (D51). */
export type WindowTreeTarget = { kind: 'project'; key: string } | { kind: 'group'; key: string };

/**
 * The window's project, to select it in the tree when the window is focused (D51). With a
 * catalog, the same order as the focus clock (`projectForFocus`): `.code-workspace`, then
 * folders. If it is not in the catalog, the `projectDir` group (Other, or the view without
 * a catalog) with some session of this window or, failing that, whose folder is inside a
 * folder of the window. `null` if the tree shows nothing of the window.
 */
export function windowTreeTarget(
  ws: { workspaceFile: string | null; folders: readonly string[] },
  projects: readonly CatalogProject[],
  groups: readonly ProjectGroup[],
  isThisWindow: (rec: SessionRecord) => boolean,
): WindowTreeTarget | null {
  let p = ws.workspaceFile ? projectForWorkspaceFile(ws.workspaceFile, projects) : null;
  for (const f of ws.folders) {
    if (p) break;
    p = projectForFolder(f, projects);
  }
  if (p) return { kind: 'project', key: p.key };
  const own = groups.find((g) => g.sessions.some((v) => isThisWindow(v.record)));
  if (own) return { kind: 'group', key: own.key };
  const folders = ws.folders.map(normalizePath);
  const inside = groups.find((g) => g.key && folders.some((f) => containsPath(f, g.key)));
  return inside ? { kind: 'group', key: inside.key } : null;
}
