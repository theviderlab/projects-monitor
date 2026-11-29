// Texts derived from a session for the tree and the status bar (architecture.md 7.3, 7.5).

import { countStates } from './derive';
import { STATE_LABEL, S } from './strings';
import { SessionView } from './types';

export function relativeTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return S.now;
  const m = Math.floor(s / 60);
  if (m < 60) return S.minutes(m);
  const h = Math.floor(m / 60);
  if (h < 24) return S.hours(h);
  return S.days(Math.floor(h / 24));
}

function firstLine(text: string | null, max = 80): string | null {
  if (!text) return null;
  const line = text.split(/\r?\n/).find((l) => l.trim() !== '')?.trim() ?? '';
  if (!line) return null;
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

/** Displayed state name; "probably answered" is distinguished from `working` (D52). */
export function stateLabel(v: SessionView): string {
  return v.derived === 'answered' ? S.probablyAnswered : STATE_LABEL[v.state];
}

/** The most useful thing to know what is going on in the session, depending on its state. */
export function sessionDetail(v: SessionView): string | null {
  const r = v.record;
  if (v.derived === 'answered') return r.message ?? r.tool; // what was answered (D52)
  switch (v.state) {
    case 'needs_permission':
    case 'needs_answer':
      return r.message ?? r.tool;
    case 'error':
      return r.message ?? r.reason;
    case 'working':
      return r.reason === 'compact' ? S.compacting : null;
    default:
      return r.lastAssistantMessage;
  }
}

/** Row label: session title, or the detail, or a short id. */
export function sessionLabel(v: SessionView): string {
  return (
    firstLine(v.record.sessionTitle) ??
    firstLine(sessionDetail(v)) ??
    S.untitledSession(v.record.sessionId.slice(0, 8))
  );
}

/** Row `description`: state + time (+ background tasks). */
export function sessionDescription(v: SessionView, nowMs: number): string {
  const parts = [stateLabel(v), relativeTime(nowMs - v.record.updatedAtMs)];
  if (v.record.backgroundTasks > 0 && v.state === 'idle') parts.push(S.background(v.record.backgroundTasks));
  return parts.join(' · ');
}

/** Project summary: `1 needs you · 2 idle`. */
export function projectSummary(views: readonly SessionView[]): string {
  const c = countStates(views);
  const parts: string[] = [];
  if (c.needsYou) parts.push(S.needsYou(c.needsYou));
  if (c.problem) parts.push(S.problem(c.problem));
  if (c.working) parts.push(S.working(c.working));
  if (c.idle) parts.push(S.idle(c.idle));
  if (!parts.length && c.ended) parts.push(S.ended(c.ended));
  return parts.join(' · ');
}

/** Status bar text with codicons: only the groups with sessions. */
export function statusBarText(views: readonly SessionView[]): string {
  const c = countStates(views);
  const parts: string[] = [];
  if (c.needsYou) parts.push(`$(bell) ${c.needsYou}`);
  if (c.problem) parts.push(`$(warning) ${c.problem}`);
  if (c.working) parts.push(`$(sync~spin) ${c.working}`);
  if (c.idle) parts.push(`$(check) ${c.idle}`);
  return parts.length ? parts.join('  ') : '$(check) 0';
}
