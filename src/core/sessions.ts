// Reading sessions\*.json (architecture.md 4.1, 4.2).

import * as fs from 'fs';
import * as path from 'path';
import { REPORTED_STATES, ReportedState, SessionHost, SessionRecord } from './types';

export const SCHEMA_VERSION = 1;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function int(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) ? v : null;
}

function obj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/**
 * Validates and normalizes the contents of a session file.
 * Returns `null` if it is unreadable, from a future version or missing essential fields
 * (architecture.md 4.3: an unreadable file is ignored and retried on the next change).
 */
export function parseSession(text: string, fileSessionId?: string): SessionRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return null;
  }
  const o = obj(raw);
  if (raw !== o) return null;

  const version = o.version === undefined ? SCHEMA_VERSION : int(o.version);
  if (version === null || version < 1 || version > SCHEMA_VERSION) return null;

  const sessionId = str(o.sessionId) ?? fileSessionId ?? null;
  if (sessionId === null || !SESSION_ID_RE.test(sessionId)) return null;
  if (fileSessionId !== undefined && sessionId !== fileSessionId) return null;

  const state = o.state;
  if (typeof state !== 'string' || !(REPORTED_STATES as readonly string[]).includes(state)) return null;

  const updatedAt = str(o.updatedAt);
  const updatedAtMs = updatedAt === null ? NaN : Date.parse(updatedAt);
  if (updatedAt === null || Number.isNaN(updatedAtMs)) return null;

  const h = obj(o.host);
  const host: SessionHost = {
    termProgram: str(h.termProgram),
    windowId: str(h.windowId),
    claudePid: int(h.claudePid),
    claudeStartedAt: str(h.claudeStartedAt),
    parentPid: int(h.parentPid),
  };

  const bg = int(o.backgroundTasks);
  return {
    version,
    sessionId,
    projectDir: str(o.projectDir),
    projectName: str(o.projectName),
    cwd: str(o.cwd),
    sessionTitle: str(o.sessionTitle),
    model: str(o.model),
    permissionMode: str(o.permissionMode),
    state: state as ReportedState,
    reason: str(o.reason),
    tool: str(o.tool),
    message: str(o.message),
    lastAssistantMessage: str(o.lastAssistantMessage),
    lastEvent: str(o.lastEvent),
    promptId: str(o.promptId),
    transcriptPath: str(o.transcriptPath),
    createdAt: str(o.createdAt),
    updatedAt,
    updatedAtMs,
    backgroundTasks: bg !== null && bg > 0 ? bg : 0,
    host,
  };
}

/** Files the extension considers sessions: `*.json`, never `*.tmp` or `*.lock`. */
export function isSessionFileName(name: string): boolean {
  return name.toLowerCase().endsWith('.json');
}

const RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

/** Reads a file, retrying if it is locked by an in-progress `File.Replace`. */
export async function readFileWithRetry(file: string, attempts = 4, delayMs = 25): Promise<string> {
  for (let i = 1; ; i++) {
    try {
      return await fs.promises.readFile(file, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (i >= attempts || !RETRY_CODES.has(code)) throw err;
      await new Promise((r) => setTimeout(r, delayMs * i));
    }
  }
}

export interface ReadSessionsResult {
  sessions: SessionRecord[];
  /** File names that could not be read or validated. */
  invalid: string[];
}

/** Reads all the sessions in the directory. A missing directory is the same as empty. */
export async function readSessionsDir(dir: string): Promise<ReadSessionsResult> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { sessions: [], invalid: [] };
    throw err;
  }

  const result: ReadSessionsResult = { sessions: [], invalid: [] };
  await Promise.all(
    names.filter(isSessionFileName).map(async (name) => {
      const id = name.slice(0, -'.json'.length);
      try {
        const rec = parseSession(await readFileWithRetry(path.join(dir, name)), id);
        if (rec) result.sessions.push(rec);
        else result.invalid.push(name);
      } catch (err) {
        // Deleted between readdir and readFile: not an error.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') result.invalid.push(name);
      }
    }),
  );
  result.sessions.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  result.invalid.sort();
  return result;
}
