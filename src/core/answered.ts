// "Probably answered" marks (D52): `state\answered\<session_id>` stores the
// `updatedAt` of the block it applies to. The mark makes the state persistent: once
// yellow, the session does not go back to red even if the window reloads or closes and
// loses its `focusLostAt`. It stops applying on its own when a new event arrives (another `updatedAt`).

import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomic } from './atomic';

/** `sessionId` → marked `updatedAt`. Temporary and unreadable files are skipped. */
export async function readAnsweredMarks(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return out; // No directory, no marks.
  }
  await Promise.all(
    names
      .filter((n) => !n.toLowerCase().endsWith('.tmp'))
      .map(async (n) => {
        try {
          const text = (await fs.promises.readFile(path.join(dir, n), 'utf8')).trim();
          if (text) out.set(n, text);
        } catch {
          // Deleted in between or locked: re-read on the next refresh.
        }
      }),
  );
  return out;
}

export async function writeAnsweredMark(dir: string, sessionId: string, updatedAt: string): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true });
  await writeFileAtomic(path.join(dir, sessionId), updatedAt);
}
