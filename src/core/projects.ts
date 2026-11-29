// Grouping by `projectDir` (architecture.md 7.2, 7.3): the view without a catalog and the
// folders of the Other group (D29). The catalog lives in catalog.ts.

import * as path from 'path';
import { mostUrgent, sortByUrgency } from './derive';
import { S } from './strings';
import { DisplayState, SessionView } from './types';

export interface ProjectGroup {
  /** Normalized path (grouping key); `''` for sessions without `projectDir`. */
  key: string;
  name: string;
  dir: string | null;
  sessions: SessionView[];
  top: SessionView | null;
}

/** `path.resolve`, without a trailing slash (except a drive root) and lowercased. */
export function normalizePath(p: string): string {
  let r = path.win32.resolve(p);
  if (r.length > 3) r = r.replace(/[\\/]+$/, '');
  return r.toLowerCase();
}

/** Is `dir` `folder` or inside it? Both paths already normalized with `normalizePath`. */
export function containsPath(folder: string, dir: string): boolean {
  return dir === folder || dir.startsWith(folder.endsWith('\\') ? folder : folder + '\\');
}

/**
 * Groups by `projectDir`. Only projects with non-`ended` sessions appear.
 * Stable order: alphabetical by name (architecture.md 7.3); sessions by urgency.
 */
export function groupByProject(views: readonly SessionView[]): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  for (const v of views) {
    const dir = v.record.projectDir;
    const key = dir ? normalizePath(dir) : '';
    let g = groups.get(key);
    if (!g) {
      const name = v.record.projectName ?? (dir ? path.win32.basename(dir) || dir : S.unknownProject);
      g = { key, name, dir, sessions: [], top: null };
      groups.set(key, g);
    }
    g.sessions.push(v);
  }
  const out: ProjectGroup[] = [];
  for (const g of groups.values()) {
    if (g.sessions.every((s) => s.state === 'ended')) continue;
    g.sessions = sortByUrgency(g.sessions);
    g.top = mostUrgent(g.sessions);
    out.push(g);
  }
  return out.sort(
    (a, b) =>
      (a.key === '' ? 1 : 0) - (b.key === '' ? 1 : 0) ||
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
      a.key.localeCompare(b.key),
  );
}

/** The only thing the timer clock covers in the project icon (D50, D54). */
const TIMER_COVERS: ReadonlySet<DisplayState> = new Set<DisplayState>(['working', 'idle', 'ended']);

/**
 * What a project's icon shows (D50, D54): the most restrictive condition, that is,
 * that of its most urgent session, with "probably answered" (D52) as `'answered'`.
 * The timer (D47) only covers what does not ask for attention (pure `working` and `idle`).
 * `undefined` = no sessions and no timer (folder icon).
 */
export function projectIconState(
  top: Pick<SessionView, 'state' | 'derived'> | null | undefined,
  timerRunning: boolean,
): DisplayState | 'answered' | 'timer' | undefined {
  const s = top ? (top.derived === 'answered' ? 'answered' : top.state) : undefined;
  if (timerRunning && (s === undefined || (s !== 'answered' && TIMER_COVERS.has(s)))) return 'timer';
  return s;
}
