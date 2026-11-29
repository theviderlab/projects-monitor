// Atomic write (tmp + rename), the same technique as the reporter (architecture.md 4.1).

import * as fs from 'fs';
import * as path from 'path';

const RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
let seq = 0;

export async function writeFileAtomic(file: string, content: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  // Unique per call: two concurrent writes from the same process do not share the temp file.
  const tmp = `${file}.${process.pid}.${++seq}.tmp`;
  await fs.promises.writeFile(tmp, content, 'utf8');
  for (let i = 1; ; i++) {
    try {
      await fs.promises.rename(tmp, file);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (i >= 5 || !RETRY_CODES.has(code)) {
        await fs.promises.rm(tmp, { force: true });
        throw err;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}
