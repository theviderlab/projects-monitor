// User activity according to the hooks (spike S16): the Claude panel is a webview and does not
// move `window.state.active`, but typing a prompt or answering a permission does leave events.

import { isNeedsYou } from './derive';
import { ReportedState, SessionRecord } from './types';

/**
 * Compares each store snapshot with the previous one and returns the time of the most recent
 * event that proves activity in this window: a new `UserPromptSubmit` or leaving a
 * `needs_*` state. The first snapshot only initializes (old events are not activity).
 */
export class HookActivity {
  private prev: Map<string, { state: ReportedState; updatedAtMs: number }> | null = null;

  update(records: readonly SessionRecord[], isThisWindow: (rec: SessionRecord) => boolean): number | null {
    const prev = this.prev;
    const next = new Map<string, { state: ReportedState; updatedAtMs: number }>();
    let latest: number | null = null;
    for (const r of records) {
      next.set(r.sessionId, { state: r.state, updatedAtMs: r.updatedAtMs });
      if (!prev) continue;
      const p = prev.get(r.sessionId);
      if (p && r.updatedAtMs <= p.updatedAtMs) continue;
      const prompt = r.lastEvent === 'UserPromptSubmit';
      const answered = !!p && isNeedsYou(p.state) && !isNeedsYou(r.state);
      if ((prompt || answered) && isThisWindow(r) && (latest === null || r.updatedAtMs > latest)) latest = r.updatedAtMs;
    }
    this.prev = next;
    return latest;
  }
}
