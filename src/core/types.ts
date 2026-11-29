// Data contract (architecture.md 4.2) and states (architecture.md 3.1).
// This module and the rest of src/core do not import `vscode`: they are tested with node:test (D26).

/** States the reporter writes. */
export type ReportedState =
  | 'working'
  | 'needs_permission'
  | 'needs_answer'
  | 'idle'
  | 'error'
  | 'ended';

/** States the extension shows: the reporter's plus the derived ones. */
export type DisplayState = ReportedState | 'stale';

export const REPORTED_STATES: readonly ReportedState[] = [
  'working',
  'needs_permission',
  'needs_answer',
  'idle',
  'error',
  'ended',
];

export interface SessionHost {
  termProgram: string | null;
  windowId: string | null;
  claudePid: number | null;
  claudeStartedAt: string | null;
  parentPid: number | null;
}

/** `sessions\<session_id>.json` file, already validated and normalized. */
export interface SessionRecord {
  version: number;
  sessionId: string;
  projectDir: string | null;
  projectName: string | null;
  cwd: string | null;
  sessionTitle: string | null;
  model: string | null;
  permissionMode: string | null;
  state: ReportedState;
  reason: string | null;
  tool: string | null;
  message: string | null;
  lastAssistantMessage: string | null;
  lastEvent: string | null;
  promptId: string | null;
  /** `transcript_path` of the last event: used to detect interruptions (architecture.md 3.3, rule 6). */
  transcriptPath: string | null;
  createdAt: string | null;
  /** ISO 8601 as the reporter wrote it (7 decimals). */
  updatedAt: string;
  /** `updatedAt` in milliseconds since epoch. */
  updatedAtMs: number;
  backgroundTasks: number;
  host: SessionHost;
}

/** Why the displayed state differs from the reported one. */
export type DerivedReason = 'process_gone' | 'stale' | 'idle_timeout' | 'interrupted' | 'answered';

export interface SessionView {
  record: SessionRecord;
  state: DisplayState;
  /** Present only if `state` is derived. */
  derived: DerivedReason | null;
}

/** `state\liveness.json` (D22). */
export interface LivenessSnapshot {
  checkedAt: string;
  /** `deadSince`: first check that saw the process dead (basis for retention, architecture.md 4.3). */
  sessions: Record<string, { claudePid: number | null; alive: boolean; deadSince?: string }>;
  windows: Record<string, { pid: number | null; alive: boolean }>;
}
