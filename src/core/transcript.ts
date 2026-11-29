// Interruption detection via the transcript (architecture.md 3.3, rule 6).
//
// Esc in a turn or in a permission dialog emits no event (spike S8), but Claude Code
// writes a user message to the transcript with `[Request interrupted by user]` or
// `[Request interrupted by user for tool use]`. If that is the last conversation entry
// and it is after `updatedAt`, the session is no longer working or waiting: it is `idle`.

import * as fs from 'fs';
import * as path from 'path';

export const INTERRUPT_MARK = '[Request interrupted by user';

const CHUNK = 64 * 1024;
const MAX_TAIL = 1024 * 1024;

export interface ConversationEntry {
  type: 'user' | 'assistant';
  timestampMs: number;
  interrupted: boolean;
}

function hasInterruptMark(content: unknown): boolean {
  if (typeof content === 'string') return content.trimStart().startsWith(INTERRUPT_MARK);
  if (!Array.isArray(content)) return false;
  return content.some(
    (c) => c && typeof c === 'object' && c.type === 'text' && typeof c.text === 'string' && c.text.trimStart().startsWith(INTERRUPT_MARK),
  );
}

/**
 * Last conversation entry (`user` / `assistant` message of the main session, with
 * `timestamp`) among the given JSONL lines. The metadata entries Claude Code
 * appends at the end (`ai-title`, `last-prompt`, `cost-state`, …) and unreadable ones are skipped.
 */
export function lastConversationEntry(lines: readonly string[]): ConversationEntry | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!o || typeof o !== 'object' || (o.type !== 'user' && o.type !== 'assistant') || o.isSidechain === true) continue;
    const ts = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN;
    if (Number.isNaN(ts)) continue;
    const message = o.message as { content?: unknown } | undefined;
    return {
      type: o.type,
      timestampMs: ts,
      interrupted: o.type === 'user' && hasInterruptMark(message?.content),
    };
  }
  return null;
}

/**
 * Reads the end of the transcript in growing windows (64 KB, 128 KB, … up to 1 MB) until it
 * finds a conversation entry: lines can be huge (tool results).
 * `null` if there is none in that range or the file cannot be read.
 */
export async function readLastConversationEntry(file: string): Promise<ConversationEntry | null> {
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(file, 'r');
  } catch {
    return null;
  }
  try {
    const size = (await fh.stat()).size;
    for (let window = Math.min(size, CHUNK); window > 0; window = Math.min(size, window * 2)) {
      const buf = Buffer.alloc(window);
      await fh.read(buf, 0, window, size - window);
      const lines = buf.toString('utf8').split('\n');
      if (window < size) lines.shift(); // The first line is truncated.
      const entry = lastConversationEntry(lines);
      if (entry || window >= size || window >= MAX_TAIL) return entry;
    }
    return null;
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** Acceptable transcript path: absolute and `.jsonl` (it comes from a file that can be edited by hand). */
export function isTranscriptPath(p: string | null): p is string {
  return !!p && path.isAbsolute(p) && p.toLowerCase().endsWith('.jsonl');
}

/** States in which an interruption leaves the session hanging (architecture.md 3.3, rule 6). */
export const INTERRUPTIBLE = new Set(['working', 'needs_permission', 'needs_answer']);

/**
 * Per-session detection cache: the transcript is only read again if its size or date
 * changed, or if a new event arrived. If the transcript was not modified after
 * `updatedAt`, there cannot be a later mark and it is not read.
 */
export class InterruptDetector {
  private cache = new Map<string, { key: string; markMs: number | null }>();

  constructor(
    private readonly read: (file: string) => Promise<ConversationEntry | null> = readLastConversationEntry,
  ) {}

  async check(sessionId: string, transcriptPath: string, updatedAtMs: number): Promise<boolean> {
    return (await this.markTime(sessionId, transcriptPath, updatedAtMs)) !== null;
  }

  /** Time of the interruption mark after `updatedAt`, or `null` if there is none (D44 uses it as a closure). */
  async markTime(sessionId: string, transcriptPath: string, updatedAtMs: number): Promise<number | null> {
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(transcriptPath);
    } catch {
      this.cache.delete(sessionId);
      return null;
    }
    if (st.mtimeMs <= updatedAtMs) return null;
    const key = `${transcriptPath}|${st.size}|${st.mtimeMs}|${updatedAtMs}`;
    const hit = this.cache.get(sessionId);
    if (hit?.key === key) return hit.markMs;
    const entry = await this.read(transcriptPath);
    const markMs = entry && entry.interrupted && entry.timestampMs > updatedAtMs ? entry.timestampMs : null;
    this.cache.set(sessionId, { key, markMs });
    return markMs;
  }

  /** Forgets sessions that no longer exist. */
  retain(sessionIds: ReadonlySet<string>): void {
    for (const id of this.cache.keys()) if (!sessionIds.has(id)) this.cache.delete(id);
  }
}
