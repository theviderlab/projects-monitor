# Architecture — Projects Monitor

How Projects Monitor works today: the signals it takes from Claude Code, the state
machine, the data and reporter contracts, the hook configuration, the extension, window
navigation, edge cases and time tracking. The *why* behind each choice is in
[`decisions.md`](decisions.md) (D1…D67); the spikes that validated the assumptions are in
[`archive/spikes.md`](archive/spikes.md) (S1…S18).

**Target platform:** Windows 10/11, desktop VS Code, local Claude Code.

When the code cites `architecture.md N.M`, it means section N.M of this document.

## Contents

1. [Overview](#1-overview)
2. [Claude Code signals](#2-claude-code-signals)
3. [State machine](#3-state-machine)
4. [Data contract](#4-data-contract)
5. [Reporter contract](#5-reporter-contract)
6. [Hook configuration (contract)](#6-hook-configuration-contract)
7. [Extension](#7-extension)
8. [Navigation between windows](#8-navigation-between-windows)
9. [Edge cases](#9-edge-cases)
10. [Time tracking](#10-time-tracking)

---

## 1. Overview

```
  VS Code window A ──┐
  Claude CLI         │
                     │
  VS Code window B ──┼─ async hooks ──▶ reporter.ps1 ──▶ sessions/<session_id>.json
  Claude CLI         │                  (reads stdin,     (lock + tmp + File.Replace)
                     │                   per-session lock)        │
  VS Code window C ──┘                                            │ fs.watch
  Claude CLI                                                      ▼
  <workspacesFolder>\*.code-workspace ──── fs.watch ──▶ Extension (in every window)
  (project catalog, D19)                              ├─ TreeView: project → sessions
                                                      ├─ StatusBar: counts per state
                                                      ├─ QuickPick: jump to a session
                                                      ├─ Liveness: PID of each session
                                                      ├─ Registry: state/windows/ (D20)
                                                      ├─ Notification: focused window,
                                                      │  shared dedupe in state/;
                                                      │  toast if none is focused (D39)
                                                      └─ Time tracking (§10): focus,
                                                         manual, closures and report

  reporter.ps1 ──▶ time/claude/<session_id>.jsonl (history, D43) ──▶ report (§10.6)
```

The project catalog and the window registry belong to the extension only: the reporter
knows nothing about workspaces and the §4.2 contract doesn't depend on them. Of time
tracking, the reporter only writes the state history (§10.2); the rest (`time\focus\`,
`time\derived\`, `manual.json`, `windows.json`, `reports.json`) belongs to the extension.

Three properties hold the design up:

1. **No contention between sessions.** Each hook writes only its own session's file;
   concurrent events of the same session are serialized with their own lock.
2. **No server.** No ports, no process to keep alive, and the state survives the
   extension being closed.
3. **Minimal contract.** The reporter and the extension share only the file schema.

---

## 2. Claude Code signals

> Event names, fields, notification types and the exec form with `args` were checked
> against the Claude Code 2.1.329 hooks documentation and against the raw input (spike
> S10). If a future version changes something, it is fixed here, not emulated (tested
> versions and the effects of a change in §2.5).

### 2.1 Events used

| Event | Matcher | Fields used | Resulting state |
| --- | --- | --- | --- |
| `SessionStart` | `startup\|resume\|clear\|compact\|fork` | `source`, `model`, `session_title`, `cwd`, `session_id` | `idle` (registers the session); with `compact`, unchanged if the session already exists (D34) |
| `UserPromptSubmit` | — | `prompt_id`, `permission_mode`, `session_title` | `working` |
| `PreToolUse` | `AskUserQuestion\|ExitPlanMode` | `tool_name`, `tool_input` (only to extract the question) | `needs_answer` |
| `PermissionRequest` | *(all tools)* | `tool_name`, `tool_input`, `permission_mode` | `needs_permission` (`needs_answer` if the tool is `AskUserQuestion` / `ExitPlanMode`, S9) |
| `Notification` | `permission_prompt\|idle_prompt\|elicitation_dialog\|agent_needs_input\|quota_auto_resume_fired\|quota_auto_resume_stale\|quota_auto_resume_disabled` | `notification_type`, `message`, `title` | depends on the type (see §3.2) |
| `PostToolBatch` | — | `tool_calls` (array; used only as a signal) | `working` (clears a permission or question already resolved) |
| `Stop` | — | `last_assistant_message`, `background_tasks` (array) | `idle` (+ `backgroundTasks` = array length) |
| `StopFailure` | *(all types)* | `error`, `error_details`, `last_assistant_message` (error text) | `error` |
| `PreCompact` | *(`manual` and `auto`)* | `trigger` | `working` with `reason: compact` (D34) |
| `PostCompact` | *(`manual` and `auto`)* | `trigger` | `idle` (manual) or the state before compacting (auto) (D34) |
| `SessionEnd` | *(all reasons)* | `reason` | `ended` |

The text of the user's `prompt` is neither used nor stored; neither are
`compact_summary` and `custom_instructions`.

Quota types (Claude Code ≥ 2.1.234, hooks documentation): after a `StopFailure` for a
usage limit, `quota_auto_resume_fired` says Claude resumed the task by itself;
`quota_auto_resume_stale`, that the limit reset while the machine was asleep and Claude
waits for an Enter; `quota_auto_resume_disabled`, that it stopped waiting without
resuming.

Common fields available in every event: `session_id`, `prompt_id` (missing until the
first prompt), `transcript_path`, `cwd`, `permission_mode` (not in all), `hook_event_name`,
`effort` (object `{level}`, tool events only). `model` and `session_title` only arrive in
`SessionStart` and may be missing (they are missing on `resume`): the last known value
is kept. In the process environment: `CLAUDE_PROJECT_DIR` and `CLAUDE_PID` (S11).

Notes from the documentation (S10): `timeout` doesn't apply to `async` hooks;
`SessionEnd` has a default budget of 1.5 s (if the reporter doesn't get to write, the
session still becomes `ended` through D15); `Stop` doesn't run when the user interrupts
the turn; `UserPromptSubmit` also fires for scheduled tasks and messages between
sessions.

### 2.2 Events deliberately not used

| Event | Why not |
| --- | --- |
| `PostToolUse` | Fires for every tool: noise and extra processes. `PostToolBatch` covers the same once per batch |
| `PreToolUse` (other tools) | Would only add "which tool is about to run"; it doesn't change the state. Used only with the §2.1 matcher |
| `SubagentStart` / `SubagentStop` | Subagents are internal; showing each one floods the view. Also, the extension's suggestions subagent carries the next prompt suggested to the user in `last_assistant_message` (S8) |
| `MessageDisplay` | Fires for every streamed text chunk: useless for state |
| `PermissionDenied` | The turn continues; it isn't a block that needs the user |
| `ConfigChange`, `InstructionsLoaded`, `FileChanged`, `CwdChanged` | Unrelated to the agent's state |

The order between `SessionStart(compact)` and `PostCompact` is neither documented nor
measured; D34 doesn't depend on it.

### 2.3 Why `Notification` isn't enough

- `permission_prompt` is only emitted once the prompt has been waiting ~6 s in the
  terminal.
- With an empty matcher it also fires on `auth_success`, `quota_auto_resume_fired`,
  `agent_completed` and `plugin_notification`: it would flag "needs you" with nothing to
  do.
- That is why the primary state comes from `PermissionRequest`, and `Notification` only
  adds the text and the question/form cases.
- The `Notification` matcher is an optimization (fewer processes), not a guarantee: the
  reporter filters by `notification_type` again and ignores any type not listed.

### 2.4 What counts as "needs answer"

- `AskUserQuestion` / `ExitPlanMode` (via `PreToolUse`) and `Notification`s of type
  `elicitation_dialog` / `agent_needs_input`.
- A question written in plain text at the end of the turn is **not** detected as
  `needs_answer`: it arrives as `Stop` and stays `idle`, with the question visible in
  `lastAssistantMessage`. Detecting it would need heuristics on the text; it is out of
  scope.
- S9 (VS Code extension): `AskUserQuestion` fires `PreToolUse` → `PermissionRequest`
  (with `tool_name: AskUserQuestion`) → after ~6 s `Notification(permission_prompt)` with
  the message *"Claude needs your permission to use AskUserQuestion"*. No
  `elicitation_dialog` arrives. That is why `PermissionRequest` for those tools maps to
  `needs_answer`, and `permission_prompt` never downgrades a `needs_answer` (rule 8 of
  §3.3).

### 2.5 Compatibility with Claude Code versions

**Tested versions** (Windows 11, 2026-11-29):

| Use | Version |
| --- | --- |
| Real transcripts (§3.3, rule 6) | 2.1.311 |
| Hook and raw-input spikes (S4–S11) | 2.1.329 (VS Code extension) |
| Daily use and clean-environment test | CLI 2.1.330, VS Code extension 2.1.332 |

There is no established minimum version: nothing earlier than 2.1.311 was tested. The
`PermissionRequest`, `PostToolBatch`, `StopFailure` and `PostCompact` events, and the
exec form with `args`, are recent; with a version that doesn't know them, those hooks
don't run or Claude Code may flag `settings.json` as invalid. **Check Setup** shows the
version of the Claude Code extension (D62), and the bug report template asks for it.

**What depends on Claude Code** (everything else is internal): the shape of the hooks in
`settings.json` (§6), the events and fields of §2.1, the `CLAUDE_PROJECT_DIR` variable,
the transcript's `[Request interrupted by user` marker (rule 6 of §3.3) and the
reporter's parent being `claude.exe` when `CLAUDE_PID` is missing (S11).

**What happens if it changes:**

| Change in Claude Code | Effect | How it shows |
| --- | --- | --- |
| New event or field | None: there is no hook for it and the reporter ignores fields it doesn't know | — |
| New value of `notification_type` or `source` | Ignored until added to the matcher (§6) and the reporter | A notification that didn't exist before is missing |
| Renamed or removed event | The state that depended on it stops updating. Without `Stop`, the session stays `working` until `stale` or until the process dies (`ended`, §4.3); without `PermissionRequest`, there is no permission alert | Stuck states in the tree |
| Renamed field | Invalid `session_id`: the event is discarded (a line in the debug log). `cwd`: `CLAUDE_PROJECT_DIR` is used first. `tool_name`, `notification_type`: the event is ignored or the message stays generic | `make logs` with `PROJECTS_MONITOR_DEBUG=1` |
| Shape of the hooks (`args`, `async`, `timeout`) | The hooks don't run, or they run synchronously and add the reporter's latency to every event | Check Setup: the self-test passes (it runs the reporter directly) but no events arrive; `/hooks` in Claude Code |
| Transcript interruption marker | Esc no longer moves the session to `idle`: it stays `working` until the next event or `stale` | `working` sessions after an Esc |

**What doesn't break:** the reporter never affects Claude Code. It always exits with 0,
never writes to stdout (Claude adds the stdout of some hooks to the context) and the
hooks are `async`, except `SessionEnd`, which with `timeout: 5` can delay the exit by at
most 5 s (D8). A payload that can't be parsed is discarded (or `session_id` and the event
are rescued, for events without fields of their own).

**Policy:** the current version of Claude Code is supported. If the contract changes, it
is fixed here (§2.1, §6, `hookGroups` and the reporter), with new fixtures taken from the
raw input; old versions aren't emulated. When the new extension version is installed,
the focused window offers **Update Hooks** (D37). To review a new Claude Code version:
`make dev-hooks` (debug log), use it for a while with permissions, questions, Esc and
`/compact`, and look at `make logs` and the tree.

---

## 3. State machine

### 3.1 States

| State | Meaning | Urgency |
| --- | --- | --- |
| `working` | Turn running | 4 |
| `needs_permission` | A tool is waiting for approval | 1 |
| `needs_answer` | The agent is waiting for an answer or a form | 2 |
| `idle` | Turn finished, waiting for the next message | 5 |
| `error` | The turn died because of a failure | 3 |
| `ended` | The session closed | 6 |
| `stale` | No signals for too long with the process alive (possible hang) | 3 |

`stale` is a derived state (no event emits it; the extension computes it) and isn't one
of the six states of the conceptual model in the README. The same goes for an `ended`
inferred because the Claude process no longer exists (see §4.3), and for the "probably
answered" `working` of a session in `needs_*` whose window had focus when the request
arrived or lost it afterwards (D52).

The list is sorted by urgency and, within each group, by `updatedAt` descending.
`snoozed` isn't a state: it is a temporary mark in the extension.

### 3.2 Transitions

| Event / condition | State |
| --- | --- |
| `SessionStart` | `idle` |
| `UserPromptSubmit` | `working` (from any state: fixes states left hanging by interruptions) |
| `PreToolUse` → `AskUserQuestion` / `ExitPlanMode` | `needs_answer` |
| `PermissionRequest` → `AskUserQuestion` / `ExitPlanMode` | `needs_answer` |
| `PermissionRequest` → any other tool | `needs_permission` |
| `Notification` → `permission_prompt` | `needs_permission` (unchanged if already in `needs_*`, rule 8 of §3.3) |
| `Notification` → `idle_prompt` | `idle` (see rule 4 of §3.3) |
| `Notification` → `elicitation_dialog` | `needs_answer` |
| `Notification` → `agent_needs_input` | `needs_answer` |
| `Notification` → `quota_auto_resume_fired` | `working` |
| `Notification` → `quota_auto_resume_stale` | `needs_answer` (Claude waits for an Enter) |
| `Notification` → `quota_auto_resume_disabled` | `error` (with the notification's `message`) |
| `Notification` → any other type | unchanged (ignored) |
| `PostToolBatch` | `working` |
| `Stop` | `idle`; `backgroundTasks` = number of background tasks |
| `StopFailure` | `error` + `error_type` |
| `PreCompact` | `working` (`reason: compact`; stores `stateBeforeCompact` if it came from `idle` / `working`); unchanged from `needs_*` |
| `PostCompact` → `manual` | `idle` |
| `PostCompact` → `auto` | `stateBeforeCompact` (or `working`); unchanged if the `PreCompact` wasn't seen |
| `SessionStart(compact)` on an existing session | no state change (refreshes `host` and `updatedAt`) |
| `SessionEnd` | `ended` |
| Claude process gone (extension) | derived `ended` |
| Interruption in the transcript after `updatedAt`, in `working` / `needs_*` (extension) | derived `idle` (rule 6 of §3.3, D33) |
| No events for `staleMinutes` in `working` / `needs_*`, process alive (extension) | derived `stale` |

### 3.3 Precedence, concurrency and out-of-order events

Hooks are `async`, so two processes of the same session can run at once and finish in
reverse order. Rules:

1. **Event time.** The reporter uses as `updatedAt` the creation time of its own process
   (`[Diagnostics.Process]::GetCurrentProcess().StartTime`, in UTC and at full
   precision), not the time of writing or of starting the script: PowerShell startup
   takes ~240 ms at rest, but up to 7.5 s were measured on a loaded machine (S11), and it
   varies between processes.
2. **Per-session lock.** The whole read → compare → merge → write cycle happens inside an
   exclusive lock: open `sessions\<session_id>.lock` with `FileShare.None`, retrying
   every 50 ms for up to 2 s. If it can't be obtained, the event is discarded, logged
   (in debug mode) and the reporter exits with 0.
3. **Discard.** Inside the lock, if the incoming `updatedAt` is **strictly less** than the
   stored one, the write is discarded. With an equal value it is applied (the result is
   idempotent).
4. **`idle_prompt`.** Never downgrades a `needs_permission` / `needs_answer`. It was never
   observed in the VS Code extension (S8); it is kept in case the CLI emits it.
5. **`PostToolBatch`** can move from `needs_permission` / `needs_answer` to `working`: it
   is the signal that the permission or question was resolved. It only arrives when the
   batch ends; meanwhile, if the session's window had focus when the request arrived or
   lost it afterwards, the extension shows it as "probably answered" (D52).
6. **Interruptions.** If the user interrupts the turn (Esc) or cancels a permission, no
   event arrives (confirmed in S8: no `Stop`, no `PermissionDenied`, no
   `PostToolUseFailure`). The state is fixed by the next `UserPromptSubmit` or by `stale`
   in the extension. Mitigation (D33): the transcript (`transcript_path`) does record
   the interruption, as a user message with the text
   `[Request interrupted by user for tool use]` (or `[Request interrupted by user]`) and a
   rejection `tool_result`. If a session is in `working` / `needs_*` and the last
   conversation entry of the transcript, later than `updatedAt`, is that marker, the
   extension shows it as `idle` (see `archive/spikes.md`, S8). A "conversation entry" is
   a `type: user` / `assistant` line, with a `timestamp` and without `isSidechain`: after
   the marker, Claude Code appends metadata (`ai-title`, `last-prompt`, `cost-state`,
   `custom-title`, `bridge-session`, …) that is skipped. The last 64 KB are read and, if
   that isn't enough (there are lines of hundreds of KB), windows twice as large up to
   1 MB. Verified against real Claude Code 2.1.311 transcripts (2026-11-23).
7. **Corrupt file.** Ignored and logged (not deleted). With the lock and `File.Replace`
   it shouldn't happen; if it does, it is rewritten from scratch with the current event,
   keeping only `createdAt` if readable.
8. **`permission_prompt` on `needs_*`.** A `Notification(permission_prompt)` doesn't change
   a `needs_answer` or `needs_permission` state: it is the echo, ~6 s later, of the dialog
   already reported by `PermissionRequest` (S9). With `needs_permission` it used to be
   rewritten (changing `reason`, `message` and `updatedAt`), and since the dedupe key is
   `<state>@<updatedAt>` (§7.6), the same permission was alerted twice if you took more
   than 6 s to approve it (2026-11-24). The `PermissionRequest` message already carries
   the tool and the detail. It only applies if the session wasn't in `needs_*` (e.g. the
   `PermissionRequest` was lost).

---

## 4. Data contract

### 4.1 Location

```
%USERPROFILE%\.claude\projects-monitor\
├─ reporter.ps1                          # copied by the installer
├─ sessions\<session_id>.json            # current state, one per session
├─ sessions\<session_id>.<pid>.tmp       # temporary write, one per process
├─ sessions\<session_id>.lock            # reporter lock (persistent)
├─ state\notified\<session_id>.<key>     # notification dedupe (extension, D23)
├─ state\snoozed\<session_id>            # snooze shared across windows (extension)
├─ state\answered\<session_id>           # "probably answered": marked updatedAt (extension, D52)
├─ state\windows\<windowId>.json         # window registry (extension, D20)
├─ state\liveness.lock                   # leader window of the process check (D22)
├─ state\liveness.json                   # result of the last check (D22)
├─ time\claude\<session_id>.jsonl        # state history (reporter, D43)
├─ time\derived\<session_id>.jsonl       # derived closures (leader, D44)
├─ time\focus\<windowId>.jsonl           # closed focus spans (extension, D46)
├─ time\focus\<windowId>.open.json       # open focus span (extension, D46)
├─ time\windows.json / windows.lock      # windowId → workspaceFile (extension, D45)
├─ time\manual.json / manual.lock        # manual time (extension, D47)
├─ time\reports.json / reports.lock      # last report per project (extension, D48)
└─ logs\reporter.log                     # only with PROJECTS_MONITOR_DEBUG=1
```

Window registry (`state\windows\<windowId>.json`), written by the extension on
activation and whenever the workspace folders change (`onDidChangeWorkspaceFolders`):

```json
{
  "windowId": "3f2b9c1e6a4d4e8f9b1a7c5d2e0f8a61",
  "pid": 9012,
  "workspaceFile": "C:\\Users\\<user>\\...\\acme-store.code-workspace",
  "folders": ["C:\\Users\\<user>\\...\\acme-store"],
  "focused": true,
  "focusChangedAt": "2026-11-22T10:15:01.000Z",
  "focusLostAt": "2026-11-22T10:12:40.000Z",
  "updatedAt": "2026-11-22T10:15:02.0000000Z"
}
```

- `focused` / `focusChangedAt` (§7.10): the window's focus and the time of the last
  change. Rewritten on `onDidChangeWindowState`. Missing in entries from older versions.
  With `focused: true`, `focusChangedAt` says since when the window has had focus: a
  later request is born "probably answered" (D52).
- `focusLostAt` (D52): last time the window lost focus since it activated. Missing if it
  hasn't lost it yet (or in older versions). Lost on reload: what has already become
  "probably answered" is held by `state\answered\`.
- `pid` is the extension host's (`process.pid`); `workspaceFile` is `null` if the window
  opened a loose folder or an unsaved workspace (`untitled:`).
- Deleted in `deactivate`. If the window dies without deactivating, the §4.3 process
  check deletes entries whose `pid` no longer exists.
- Written with the same atomic technique (tmp + rename) the reporter uses.

Reporter write:

1. Serialize to `<session_id>.<pid>.tmp` with `[IO.File]::WriteAllText` and
   `UTF8Encoding($false)` (UTF-8 **without BOM**). `Set-Content -Encoding UTF8` adds a BOM
   in PowerShell 5.1.
2. Replace the target with `[IO.File]::Replace(tmp, target, [NullString]::Value)`; if the
   target doesn't exist, `[IO.File]::Move`. Passing `$null` fails (*"The path is not of a
   legal form"*): PowerShell turns it into `""` when binding it to a `string` (S6).
   `Move-Item -Force` doesn't work: in 5.1 it deletes and then moves, and isn't atomic.
3. If `Replace` fails with a sharing violation (the extension is reading), retry up to 5
   times every 20 ms.
4. The final file is never written directly. The per-PID name keeps two processes from
   overwriting each other's temporary file.

The extension ignores `*.tmp` and `*.lock` when listing and watching the directory, and
retries the read if it finds the file locked.

### 4.2 Schema (version 1)

```json
{
  "version": 1,
  "sessionId": "00893aaf-19fa-41d2-8238-13269b9b3ca0",
  "projectDir": "C:\\Users\\<user>\\...\\projects-monitor",
  "projectName": "projects-monitor",
  "cwd": "C:\\Users\\<user>\\...\\projects-monitor\\src",
  "sessionTitle": null,
  "model": "claude-opus-5-5",
  "permissionMode": "default",
  "state": "needs_permission",
  "reason": "Bash",
  "tool": "Bash",
  "message": "Claude needs your permission to use Bash",
  "lastAssistantMessage": "I'll run the tests and let you know.",
  "lastEvent": "PermissionRequest",
  "promptId": "550e8400-e29b-41d4-a716-446655440000",
  "transcriptPath": "C:\\Users\\<user>\\.claude\\projects\\<project>\\00893aaf-19fa-41d2-8238-13269b9b3ca0.jsonl",
  "createdAt": "2026-11-20T14:02:11.1200000Z",
  "updatedAt": "2026-11-20T14:07:43.9812345Z",
  "backgroundTasks": 0,
  "stateBeforeCompact": null,
  "host": {
    "termProgram": "vscode",
    "windowId": "3f2b9c1e6a4d4e8f9b1a7c5d2e0f8a61",
    "claudePid": 1234,
    "claudeStartedAt": "2026-11-20T14:02:10.8000000Z",
    "parentPid": 5678
  }
}
```

Field rules:

- `version`: integer, for migrating on read (§4.4).
- `projectDir` / `projectName`: from `CLAUDE_PROJECT_DIR`. It is the project's identity.
- `cwd`: informational; may differ from `projectDir` (worktree, `cd`, `/add-dir`).
- `state`: one of the §3.1 values the reporter emits (never `stale`). Always in English.
- `reason`: readable reason for the state (`permission_prompt`, `rate_limit`, `Bash`, …).
- `message`: text of the notification, the tool or the question, truncated to 300
  characters.
- `lastAssistantMessage`: truncated to 500 characters; kept across turns until a new one
  arrives.
- `createdAt` / `updatedAt`: ISO 8601 in UTC with 7 decimals (.NET `o` format), so the
  §3.3 comparison doesn't tie because of rounding to milliseconds.
- `backgroundTasks`: length of the `background_tasks` array of the last `Stop`; the UI
  shows it as a subtitle (`idle · 2 background`).
- `transcriptPath`: `transcript_path` of the last event. Only the interruption detection
  uses it (D33); the extension accepts it only if it is absolute and `.jsonl`. It may be
  missing in files written by older versions until the next event.
- `stateBeforeCompact`: `idle` / `working` / `null`. Written by `PreCompact` and consumed
  by `PostCompact` (D34); the extension doesn't read it. `transcriptPath` and
  `stateBeforeCompact` were added without changing the schema version: they are
  additive.
- `reason: compact` with `state: working` is shown as *Compacting conversation*.
- `host.claudePid` / `host.claudeStartedAt`: PID and start time of the Claude Code
  process. The PID comes from the `CLAUDE_PID` environment variable and the time from
  `(Get-Process -Id $env:CLAUDE_PID).StartTime` (~55 ms; beware: `$pid` is the automatic
  variable with the reporter's own PID); if `CLAUDE_PID` is missing, the reporter's parent
  is used via `Win32_Process` (it is `claude.exe` directly, with no intermediary; S11).
  The start time avoids mistaking the session for another process if Windows reuses the
  PID. They are computed on the session's first event and reused; recomputed on
  `SessionStart`, because `resume` keeps the `session_id` with another process (S8).
- `host.parentPid`: PID of `claude.exe`'s parent. In official-extension sessions it is the
  window's extension host (attribution fallback, see §8).
- `host`: window attribution and process liveness data; any field may be missing
  (`null`).
- Unknown fields are preserved on rewrite (`ConvertTo-Json -Depth 10`; the default, 2,
  truncates nested objects).

### 4.3 Purge and staleness

| Situation | Action |
| --- | --- |
| `SessionEnd` | `state = ended`; kept for `retentionMinutes` from `updatedAt`, then deleted |
| Claude process gone (or PID reused by another process) | shown as `ended` and follows the same retention, in any state, counted from `deadSince` (D32) |
| No events for more than `staleMinutes` in `working` / `needs_*`, process alive | `stale` (not deleted) |
| `needs_permission` / `needs_answer` with the process alive | never deleted automatically |
| No `host.claudePid` (couldn't be resolved) | only the time threshold applies; `idle` without events for 24 h → `ended` |
| Unreadable file | ignored; retried on the next change |

Process check (D22): every 60 s, the leader window checks in a single batch the PIDs of
the sessions that aren't `ended` (`process.kill(pid, 0)` for existence and, for those
that exist, a single `powershell.exe Get-Process -Id …` with the start time). The leader
is the window holding `state\liveness.lock` (created with `wx`, with its `pid` and
renewed every cycle); if the lock's `mtime` exceeds 2 min, another window replaces it.
The result is written atomically to `state\liveness.json`:

```json
{
  "checkedAt": "2026-11-23T10:15:02.000Z",
  "sessions": {
    "<sessionId>": { "claudePid": 1234, "alive": true },
    "<otherSession>": { "claudePid": 5678, "alive": false, "deadSince": "2026-11-23T10:09:01.000Z" }
  },
  "windows":  { "<windowId>": { "pid": 9012, "alive": true } }
}
```

`deadSince` is the `checkedAt` of the first check that saw that process dead; each cycle
copies it from the previous result while the PID stays the same. If the previous result
doesn't have it (older version), its `checkedAt` is used.

The other windows only read that file (with `fs.watch`). A session whose `claudePid`
doesn't match the one recorded in `liveness.json` (resume with another process) is
treated as unchecked until the next cycle. The window registry `pid`s (D20) are checked
in the same batch; the leader deletes dead entries from `state\windows\`.

**Purge (D32).** After writing `liveness.json`, the leader deletes the sessions that
ended more than `retentionMinutes` ago (with the value of its own configuration): the
`.json`, its `.lock` (if a reporter holds it, it is left for the next cycle), its snooze,
its `state\answered\` marker (D52) and its `state\notified\` files. Before deleting it
re-reads the file and aborts if `updatedAt` changed. In the same cycle it deletes orphans
older than 10 min: `.lock` and `.tmp` without a session in `sessions\`, and `notified\`,
`snoozed\` and `answered\` markers of sessions that no longer exist. If it purged any
session, the view reloads.

The thresholds are configurable (`projectsMonitor.staleMinutes`,
`projectsMonitor.retentionMinutes`).

### 4.4 Schema versioning

Every file Projects Monitor owns carries an integer version (`version` in JSON files,
`v` in JSONL lines). The extension migrates on read and **never writes a version it
doesn't understand**: a file from a later version (or one it can't parse) is read
tolerantly where possible, but never rewritten, so a newer extension's data isn't lost.
New fields are additive and don't bump the version; unknown keys are preserved on
rewrite.

---

## 5. Reporter contract

- One process per event. Invoked in exec form, with `powershell.exe` and `-File`.
- On `SessionEnd` (synchronous) it does the minimum: lock, read, change
  `state`/`reason`/`updatedAt`, write. It doesn't resolve PIDs or query processes, so it
  finishes well within the budget.
- Reads the event JSON from **stdin**, as explicit UTF-8:
  `New-Object IO.StreamReader([Console]::OpenStandardInput(), (New-Object Text.UTF8Encoding($false)))`.
  PowerShell 5.1's default read uses the OEM code page and breaks accents, `ñ` and emoji.
- **Never writes to stdout** (Claude Code would take the text as context) and **always
  exits with code 0** (a failing hook can block or generate feedback).
- No network, doesn't read other files, deletes nothing but its own `.tmp`.
- Creates `sessions\` if it doesn't exist, and `time\claude\` when it appends the first
  history line (D43, §10.2).
- Takes the session lock (§3.3, rule 2) before reading the current file.
- Filters by `notification_type` even though the matcher already does.
- Idempotent: the same event twice leaves the same result.
- On error, writes to `logs\reporter.log` only if `PROJECTS_MONITOR_DEBUG=1` and exits
  with 0 anyway.
- Depends on no external modules and not on the PowerShell profile.

Input → output mapping, summarized:

| Input | Output |
| --- | --- |
| `session_id` | file name and `sessionId` |
| `hook_event_name` + `notification_type` / `tool_name` | `state`, `reason`, `lastEvent` |
| `CLAUDE_PROJECT_DIR` | `projectDir`, `projectName` |
| `cwd` | `cwd` |
| `model`, `session_title`, `permission_mode` | fields with the same name (if present) |
| `transcript_path` | `transcriptPath` |
| `message` / `tool_name` / question from `tool_input` | `message`, `tool` |
| `last_assistant_message` | `lastAssistantMessage` |
| `background_tasks` | `backgroundTasks` (array length) |
| `StopFailure.error` | `reason`; `last_assistant_message` → `message` |
| Creation time of the reporter process | `updatedAt` |
| `PROJECTS_MONITOR_WINDOW`, `TERM_PROGRAM` | `host.windowId`, `host.termProgram` |
| `CLAUDE_PID` (or the reporter's parent) + its start time | `host.claudePid`, `host.claudeStartedAt` |
| Parent of `claude.exe` | `host.parentPid` |

Costs to avoid in the reporter: `Add-Type` (compiles C# on every run, seconds) and CIM
queries except as a fallback.

Details fixed in the implementation ([`scripts/reporter.ps1`](../scripts/reporter.ps1)):

- **Host outside the lock.** Resolving Claude's PID, start time and parent costs from
  55 ms to several seconds (CIM, S11). It is done **before** taking the lock, using an
  unlocked read of the file as a hint of whether it is needed; inside the lock the result
  is reused. Resolving it inside, concurrent events would exhaust the 2 s wait.
- **`message` per event:** `PermissionRequest` → `Claude needs your permission to use
  <tool>: <detail>` (the detail is the first of `description`, `command`, `file_path`,
  `notebook_path`, `url`, `pattern`, `query`); `AskUserQuestion` → the text of the first
  question; `ExitPlanMode` → `Plan ready for review`; `Notification` → its `message`;
  `StopFailure` → `last_assistant_message` or, if missing, `error_details`.
  `UserPromptSubmit`, `PostToolBatch`, `Stop` and `SessionEnd` clear it, as well as
  `tool`.
- **Events that change nothing don't write:** `PreToolUse` for other tools, unlisted
  `Notification` types, `permission_prompt` on `needs_*`, `idle_prompt` on `needs_*`,
  `PreCompact` on `needs_*` and `PostCompact(auto)` without a previous `PreCompact` exit
  without touching the file (or `updatedAt`).
- **Unreadable input:** if `ConvertFrom-Json` fails (huge or malformed payload) and the
  event is `PostToolBatch`, `UserPromptSubmit` or `SessionEnd`, `session_id` and
  `hook_event_name` are extracted with a regex and the transition is applied. Any other
  case is discarded.
- **`session_id`** must match `^[A-Za-z0-9_-]{1,128}$`; otherwise it is discarded (avoids
  paths outside `sessions\`).
- **Debug log without content:** errors are logged with the exception type only, because
  `ConvertFrom-Json` messages quote the input (and with it, the prompt).
- **Test-only variables:** `PROJECTS_MONITOR_ROOT` (alternative root folder) and
  `PROJECTS_MONITOR_EVENT_TIME` (event time in ISO 8601, instead of the process time).
- **Measured duration:** ~0.8 s per `SessionEnd` and ~1 s per `SessionStart` (with host
  resolution), end to end, including PowerShell startup.

---

## 6. Hook configuration (contract)

This is what the install command writes to `%USERPROFILE%\.claude\settings.json`, inside
the existing `hooks` object. Paths are absolute: the exec form has no variable expansion,
so they are resolved at install time. The exact shape (`command` + `args`, `async`,
`timeout`) was confirmed in S4 and S10.

Every entry uses the same hook object, except `SessionEnd`:

```json
{ "type": "command", "command": "powershell.exe",
  "args": ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "C:\\Users\\<user>\\.claude\\projects-monitor\\reporter.ps1"],
  "async": true }
```

(`timeout` doesn't apply to `async` hooks, S10; that is why it isn't written.)

`SessionEnd` uses `<hook-end>`: the same object with `"async": false, "timeout": 5`. With
`async` the hook is launched but Claude kills it on exit, before it writes (S8); in
synchronous mode Claude waits for it and the `timeout` extends the 1.5 s budget.

Groups per event (`<hook>` is the object above):

```json
{
  "hooks": {
    "SessionStart":      [{ "matcher": "startup|resume|clear|compact|fork", "hooks": [<hook>] }],
    "UserPromptSubmit":  [{ "hooks": [<hook>] }],
    "PreToolUse":        [{ "matcher": "AskUserQuestion|ExitPlanMode", "hooks": [<hook>] }],
    "PermissionRequest": [{ "hooks": [<hook>] }],
    "Notification":      [{ "matcher": "permission_prompt|idle_prompt|elicitation_dialog|agent_needs_input|quota_auto_resume_fired|quota_auto_resume_stale|quota_auto_resume_disabled", "hooks": [<hook>] }],
    "PostToolBatch":     [{ "hooks": [<hook>] }],
    "Stop":              [{ "hooks": [<hook>] }],
    "StopFailure":       [{ "hooks": [<hook>] }],
    "PreCompact":        [{ "hooks": [<hook>] }],
    "PostCompact":       [{ "hooks": [<hook>] }],
    "SessionEnd":        [{ "hooks": [<hook-end>] }]
  }
}
```

Installer requirements (`Projects Monitor: Install or Update Hooks`):

1. Read the existing `settings.json`; create it if it doesn't exist.
2. **Don't replace** other hooks: add only our own groups, identifiable by the reporter
   path.
3. Be idempotent: if they are already installed with the same path, don't duplicate.
4. Save a `settings.json.bak-<timestamp>` backup before writing.
5. Validate the resulting JSON before saving; if it fails, abort without touching the
   original.
6. Copy `reporter.ps1` to the target folder (by content, without alternate streams, D61)
   and resolve the absolute paths. Also, on every activation, if the reporter copy exists
   and its hash differs from the one the extension ships, it is copied again (D25).
7. When done, say that Claude Code sessions already open don't pick up the new hooks
   until they restart, and suggest checking with `/hooks`.
8. `Uninstall Hooks`: remove only the groups that point to the reporter; never delete the
   rest of the file or the recorded sessions.
9. Uninstalling the extension doesn't run `Uninstall Hooks`. A `vscode:uninstall` script is
   registered in `package.json` (`node ./out/src/uninstall.js`) that removes our groups,
   with a backup; VS Code runs it with Node when the uninstall completes (after a
   restart). If it doesn't run, the reporter stays installed and harmless (it keeps
   writing files nobody reads). Documented in the README.
10. Outdated hooks (D37): on activation, the focused window compares our groups with those
    of this section and, if they differ, offers **Update Hooks** (same merge, with a
    backup).
11. Missing hooks (D56): if there are no groups of ours but the reporter copy exists
    (there was an installation), the focused window offers **Reinstall Hooks** · **Don't
    Ask Again**. Typical case: the item 9 `vscode:uninstall` of an older extension ID
    removed the hooks it shares with the new one. Not offered if the user removed them
    with `Uninstall Hooks` or chose **Don't Ask Again** (a `globalState` marker that
    `Install Hooks` clears).
12. Self-test (D61): after installing, updating or reinstalling, the installed reporter
    runs once, like the hook, against a temporary folder. If it doesn't write the
    session, a warning gives the cause and a **Check Setup** button (D62); if it works,
    nothing is shown.
13. Consent and first run (D63): the install modal explains what it touches and how to
    undo it. If there was never an installation (neither hooks nor reporter copy), the
    focused window offers once **Install Hooks…** · **Show Walkthrough**.

---

## 7. Extension

### 7.1 Identity and activation

- `name`: `projects-monitor` (ID `theviderlab.projects-monitor`, `displayName` "Projects
  Monitor", D56, D58), single prefix `projectsMonitor.` for commands, settings and
  `contextValue`. Runs on the UI side (`extensionKind: ["ui"]`) and also in Restricted
  Mode and in virtual workspaces (D60).
- View: `projectsMonitor.sessions` in the `projects-monitor` container.
- Activation: `onStartupFinished` + `onView:projectsMonitor.sessions`.
- The container icon must be an SVG in `media/` (the activity bar doesn't accept
  codicons).

### 7.2 Project catalog (D19)

- Source: the `*.code-workspace` files at the top level of
  `projectsMonitor.workspacesFolder` (no recursion). Project name = file name without the
  extension.
- The folder is watched with `fs.watch` (150 ms debounce; polling as a fallback, as in
  §7.4): a new workspace appears, a deleted or renamed one disappears or changes name,
  and changes in its `folders` are picked up immediately.
- Only `folders[].path` is read from each file. Relative paths are resolved against the
  `.code-workspace`'s folder; `uri`s that aren't `file:` are ignored.
- `.code-workspace` files are JSONC (comments and trailing commas). Since the extension
  has no `dependencies`, an own minimal parser strips comments and trailing commas
  before `JSON.parse`. An unreadable file is still listed (it can be opened), but without
  folders to associate sessions, with a warning in the tooltip.
- **Session → project association**, in order:
  1. If the session has `host.windowId` and that window is in the registry (D20) with a
     catalog `workspaceFile`, that is its project.
  2. Otherwise, the workspace with a folder equal to `projectDir` or an ancestor of it; if
     there are several, the one with the longest (most specific) folder wins and, on a
     tie, the first by name.
  3. If none matches, the session goes to the **Other** group (grouped by `projectDir`, as
     without a catalog).
  Paths are compared normalized (`path.resolve`, no trailing slash, case-insensitive).
- Without `workspacesFolder` configured, there is no catalog: the view groups by
  `projectDir` and shows only projects with live sessions. The same if the folder doesn't
  exist or has no `.code-workspace` (with the §9 warning).
- `workspacesFolder` has `machine` scope (a path isn't synced and a workspace can't
  override it) and accepts `~` and `%VAR%`. When it changes, the catalog reloads without
  restarting.
- The association is the source of the project name across the whole UI (tree,
  QuickPicks, status bar, notifications): the `.code-workspace` name if the session is
  associated and, otherwise, the reporter's `projectName`.
- For step 1 and for the `folder-opened` icon, each window loads the whole registry
  (`state\windows\`) and watches it. An entry of a dead window lasts until the leader's
  purge (≤ 60 s); the PID isn't checked when associating.
- **Remote workspaces (D38):** if the file has `remoteAuthority`, the project is marked
  as remote. Its folders (`uri` `vscode-remote://…` or `path`) are only shown in the
  tooltip and don't take part in the association: a Windows session never falls into a
  remote project. Example:

  ```jsonc
  {
    "remoteAuthority": "wsl+Ubuntu-24.04",
    "folders": [{ "uri": "vscode-remote://wsl+ubuntu-24.04/home/<user>/src/<repo>" }]
  }
  ```
- The reading, parser and association code lives in `src/core/catalog.ts` (no `vscode`).
- Out of scope: importing Project Manager's `projects.json`, tags, favorites, git repo
  detection, loose folders in the catalog.

### 7.3 Tree

- Two levels: project → sessions.
- With a catalog, **all** projects are shown, with or without sessions, in **stable**
  alphabetical order: the list isn't reordered when a state changes, to keep a
  launcher's visual memory. The **Other** group goes last, only if it has live sessions,
  and it is the only three-level one: Other → folder → sessions (D29). Urgency ordering
  lives in the status bar and the QuickPick (§7.5); within a project, sessions are
  sorted by urgency.
- `ended` sessions of a catalog project: only if the project also has some live session
  (D30).
- Project icon: that of its most urgent session (not counting `ended`); without sessions,
  `folder` (or `folder-opened` if it is open in some window, per the D20 registry). A
  remote project (D38) uses `remote`, shows the machine (`WSL: Ubuntu-24.04`) in the
  `description` and never appears as open: its window doesn't publish to the local
  registry. `description`: summarized count (`1 needs you · 2 idle`); empty if it has no
  sessions. A project without live sessions can't be expanded. `tooltip`: path of the
  `.code-workspace`, its folders and, if it couldn't be read, the warning.
- Click on a project: `code "<file>.code-workspace"` (focuses the window that has it
  open or opens a new one; S13). Inline actions: **Open in New Window** and **Open in
  Current Window** (`vscode.openFolder` with `forceNewWindow: false`, which replaces the
  current workspace: it is the user's explicit action).
- **Focused-window selection (D51):** on gaining focus (and when activating focused), the
  window's tree selects its own project with `TreeView.reveal` (`select`, without
  `focus` or `expand`). Project: the catalog one by `.code-workspace` or folder (like the
  focus clock, §10.3); otherwise, the `projectDir` group (Other or without a catalog)
  with a session of the window or inside one of its folders (`windowTreeTarget` in
  `core/catalog.ts`). With the view hidden it isn't revealed (that would open it): it
  stays pending until the view is shown. If the tree doesn't show the project yet, it
  stays pending until the next refresh. A pending reveal is dropped on focus loss or on
  any selection. If the window has no node, the previous selection stays (the API doesn't
  allow deselecting).
  Also, after a **click in the tree** that jumps to another window (project or session;
  the commands receive `fromTree` as the second argument), the source window reveals its
  own project with `select` **and** `focus`: that way the focus outline doesn't stay on
  the clicked item while the selection is on another. The click already put the keyboard
  in the tree, so `focus` takes it from nobody. Not done if the click was on the project
  or a session of the same window, nor from the QuickPick, the toast or a notification.
- `TreeItem.id = sessionId` to keep selection and expansion across refreshes; for
  projects, the `.code-workspace` path; `other` for the Other group and
  `other:<folder>` for its folders.
- `contextValue` distinguishes `needsPermission`, `needsAnswer`, `working`, `idle`, `error`,
  `stale`, `ended`, to enable inline actions through menus.
- `description`: state + elapsed time (+ `N background` if `backgroundTasks > 0`).
  `tooltip`: a `MarkdownString` with icon and state, reason for the derived state, title,
  project, path, `cwd` (if different), model, message, `lastAssistantMessage`, time,
  snooze and window. All content that comes from the session goes in with `appendText`
  (escapes Markdown and icons) and `isTrusted` stays `false`: a message can't inject links
  or commands. Projects and the status bar use the same format.
- Inline action **Remove from List** (`dismissSession`) on `ended` sessions; in the context
  menu, on all of them (D35). **Clear Ended Sessions** in the view's `…` menu.
- Icons: `bell-dot` (red) permission, `comment-discussion` (orange) answer, `sync~spin`
  (yellow) working, `check` (green) idle, `error` (red) error, `warning` (gray) stale,
  `circle-slash` ended. A "probably answered" session (D52) uses `bell` (yellow), with
  *Probably answered* in the `description` and the request and a note in the tooltip.
  The project shows the most restrictive condition (D54): the icon of its most urgent
  session, with "probably answered" as a yellow `bell` above `working`; with its timer
  running, `watch` (yellow), unless there is a permission, a question, an error, a
  `stale` session or a "probably answered" one (D50, D54).
- Without a catalog, projects without live sessions aren't shown.

### 7.4 Refresh

- `fs.watch` on `sessions\` with a 150 ms debounce, ignoring `*.tmp` and `*.lock`.
- `fs.watch` on `workspacesFolder` (only `*.code-workspace`) and on `state\windows\`, with
  the same debounce.
- If `fs.watch` fails, polling every 2 s (configurable).
- A 30 s timer to recompute relative times and `stale`.
- A 60 s timer for the process check (§4.3): the leader window runs it and the others
  watch `state\liveness.json` (D22).
- Re-reading the whole directory is cheap: it is tens of small files.

### 7.5 Status bar and QuickPick

- Left-aligned item: `$(bell) 1  $(warning) 1  $(sync~spin) 1  $(check) 3` (needs you,
  `error` / `stale`, working, idle; zero counts aren't shown). A "probably answered"
  session (D52) adds to `working`, not to the bell. With a timer running there is a
  second item, `$(watch) <project> 1:23` (§10.5).
- Tooltip: list of projects with their state.
- Command: QuickPick with every session, sorted by urgency, with description and time.
  Shortcut: `Ctrl+Alt+M`.
- Separate command, `openProject`: QuickPick with the catalog projects, to open or focus
  without going through the panel. First those with a session that needs you, has an
  error or is `stale`, by urgency; then the rest, alphabetically.
  `openProjectNewWindow` and `openProjectHere` use the same QuickPick when invoked from
  the palette; from the tree they receive the project.

### 7.6 Notifications

- Compact alert with `withProgress` in `Notification` (D53): the project in the title
  and, in the message, first the **Go** · **Snooze** · **Dismiss** links (`command:` with
  the `session_id`) and then the state and the detail (`notificationText`). VS Code shows
  it as `project: Go · Snooze · Dismiss — state — detail` and, with the card collapsed,
  cuts the end: a long detail never hides the links. With `increment: 100` so the bar
  isn't visible, and without buttons. **Go** and **Snooze** do the same as the
  `focusSession` and `snoozeSession` commands; **Dismiss** only closes the alert. All
  three close it. The session text goes through `neutralizeLinks` so it never forms an
  executable link.
- The window that showed it closes it when it stops being current
  (`staleNotifications`: the session left the candidates or its `notifyKey` changed),
  even without focus, or after 10 s with focus (`NOTIFICATION_FOCUSED_MS`). Once closed it
  doesn't stay in the notification center.
- Only a window with `vscode.window.state.focused` true notifies.
- Blocks of sessions running in the focused window aren't alerted (step 1 of §8): their
  dedupe file is claimed without showing anything (D31). This also applies to pending
  alerts evaluated on regaining focus.
- If no window is focused, the transition stays pending. When a window regains focus
  (`onDidChangeWindowState`), it shows the pending ones that are still current (if the
  session already left `needs_*` / `error`, it isn't alerted). With `toast` on, a Windows
  toast goes out instead (§7.10).
- **Dedupe shared across windows (D23):** before notifying, the window creates
  `state\notified\<session_id>.<key>` in exclusive mode (`wx`), where `key` is a short
  hash of `<state>@<updatedAt>`. If creation fails because it exists, another window
  already alerted. Then it deletes the same session's files with another key. One
  notification per block, not per refresh or per window.
- The logic doesn't depend on detecting transitions: on every refresh (and on regaining
  focus) the focused window walks the sessions in a `notifyOn` state, not snoozed, and
  alerts those without their dedupe file. Accepted consequence: when VS Code opens, the
  current blocks nobody has alerted yet are alerted.
- Snooze also lives in `state\snoozed\<session_id>` (with the expiry time), so it applies
  in every window; `globalState` doesn't sync reliably between open windows.
- A "probably answered" session (D52) counts as `working`: it isn't alerted, not even if
  its alert was pending.
- `idle` and `ended` aren't notified. `error` and `needs_*` are, per
  `projectsMonitor.notifyOn`. Exception (D41): the end of a turn (`idle` from `Stop`, ≤ 10
  min old) of a priority project, with `priorityNotifyOnFinish` (see §7.10).

### 7.7 Commands

| Command | Function |
| --- | --- |
| `projectsMonitor.refresh` | Re-read sessions and catalog (view menu) |
| `projectsMonitor.focusSession` | Navigate to the project's window |
| `projectsMonitor.openProject` | Focus or open a catalog project (from the tree or a QuickPick) |
| `projectsMonitor.openProjectNewWindow` | Open the project in a new window |
| `projectsMonitor.openProjectHere` | Open the project in the current window (replaces the workspace) |
| `projectsMonitor.revealWorkspacesFolder` | Open the workspaces folder in Windows Explorer |
| `projectsMonitor.selectWorkspacesFolder` | Choose the workspaces folder (dialog; saves the global setting). Also offered by the §9 warning |
| `projectsMonitor.openPanel` | Open the sessions QuickPick |
| `projectsMonitor.installHooks` | Install or update reporter + hooks (*Install or Update Hooks*) |
| `projectsMonitor.uninstallHooks` | Remove our hooks |
| `projectsMonitor.checkSetup` | Installation diagnostics in the *Projects Monitor* output channel (D62) |
| `projectsMonitor.showWalkthrough` | Open the *Get Started with Projects Monitor* walkthrough (D63) |
| `projectsMonitor.snoozeSession` | Silence for `snoozeMinutes` (file in `state\snoozed\`) |
| `projectsMonitor.dismissSession` | Remove from the list: deletes the session file, in any state; a live session reappears with its next event (D35) |
| `projectsMonitor.clearEnded` | Delete every session shown as `ended` |
| `projectsMonitor.togglePriority` | Mark or unmark a project as priority (project context menu; D40) |
| `projectsMonitor.startTimer` | Start a project's manual timer; other projects' timers keep running (D47) |
| `projectsMonitor.stopTimer` | Stop a timer (the node's, the only one, or a chosen one); if it ran > 4 h or crossed midnight, offers **Stop at…** (§10.5) |
| `projectsMonitor.addTimeEntry` | Add a manual span with start and end (§10.5) |
| `projectsMonitor.editTimeEntries` | Edit or delete a project's manual spans (§10.5) |
| `projectsMonitor.showTimeReport` | Open the hours report (§10.6) |

### 7.8 Configuration

Until D56 the settings were called `claudeMonitor.*`; on activation, the extension copies
once the old global values that have no new value.

| Setting | Default |
| --- | --- |
| `projectsMonitor.workspacesFolder` | `""` (no catalog) |
| `projectsMonitor.pollInterval` | `2000` |
| `projectsMonitor.staleMinutes` | `60` |
| `projectsMonitor.retentionMinutes` | `60` |
| `projectsMonitor.snoozeMinutes` | `30` |
| `projectsMonitor.notifyOn` | `["needsPermission","needsAnswer","error"]` |
| `projectsMonitor.toast` | `true` (D39) |
| `projectsMonitor.priorityProjects` | `[]` (D40; `application` scope) |
| `projectsMonitor.priorityNotifyOnFinish` | `true` (D41; `application` scope) |
| `projectsMonitor.prioritySound` | `%WINDIR%\Media\Windows Notify System Generic.wav` (S15); `""` turns the sound off (D40) |
| `projectsMonitor.focusTracking` | `true` (D46; `application` scope) |
| `projectsMonitor.focusIdleMinutes` | `10` (D46; confirmed by S16: less would cut reading time in the Claude panel; `application` scope) |
| `projectsMonitor.timeRetentionDays` | `400`; `0` = never (D49; `application` scope) |

### 7.9 Internationalization

UI strings in English, in a single module (`src/core/strings.ts`), all through `t()`,
wired to `vscode.l10n.t()` on activation (D36). The manifest texts (commands, view,
configuration) live in `package.nls.json`. To translate: add `package.nls.<lang>.json`,
`l10n/bundle.l10n.<lang>.json` (keys = the English text with `{0}`) and
`"l10n": "./l10n"` in `package.json`.

### 7.10 Alerts outside VS Code and priority projects

**Shared focus.** Each window adds to its `state\windows\` entry (D20) two additive
fields, `focused` (bool) and `focusChangedAt` (ISO 8601), and rewrites it on
`onDidChangeWindowState` (only if `focused` changed). The catalog announces focus changes
with its own event (`onDidChangeFocus`) that doesn't redraw the tree. The window's own
entry is replaced by the window's real state; entries of windows whose `pid` no longer
exists are ignored, and an entry without `focused` counts as unfocused. "No window
focused" means that every live entry has `focused: false` and the most recent
`focusChangedAt` is ≥ 3 s old. On losing focus, each window schedules an evaluation for
when the margin is met, in addition to the one it does on every refresh. Since D52 the
entry also carries `focusLostAt`; when the focus or `focusLostAt` of any window changes,
each window recomputes the derived states.

**Alert channel** for a session in a `notifyOn` state, not snoozed and without its dedupe
file:

| Situation | Channel |
| --- | --- |
| A window is focused | In-app notification in that window (§7.6, with D31) |
| None focused, `toast: true` | Toast, from the window that claims the dedupe file |
| None focused, `toast: false` | Pending until focus returns (original D4) |

- **Toast:** `powershell.exe -NoProfile -WindowStyle Hidden` with a script that uses
  `Windows.UI.Notifications.ToastNotificationManager` (WinRT), with VS Code's
  AppUserModelID (`Microsoft.VisualStudioCode`, S14), `Tag` = `session_id` and `Group` =
  `projects-monitor`. Always with `<audio silent="true"/>`. It carries a title (project),
  state and message, and `activationType="protocol"` with
  `<vscode.env.uriScheme>://<extension id>/focus?session=<id>`. The extension registers a
  `window.registerUriHandler` that validates the `session_id` (same pattern as the
  reporter) and calls `focusSession`. All session text is XML-escaped; the script gets
  the data on stdin, never interpolated into the command line.
- **If the toast fails** (PowerShell exits with an error or the timeout expires), the
  window deletes the dedupe file it claimed: the alert becomes pending again and goes out
  inside VS Code when focus returns. If Windows suppresses it (Do Not Disturb), there is
  no way to detect it: the block stays visible in the tree and the status bar.
- **Priority projects (D40):** matched by the name the UI shows (§7.2): the
  `.code-workspace` or, in **Other** and without a catalog, the `projectName`,
  case-insensitive. Marked with `★` at the start of the project's (or folder's)
  `description` and in the tooltip. `togglePriority` is in the context menu of projects and
  folders, and in the palette (with the projects QuickPick). If you rename the
  `.code-workspace`, the mark is lost and has to be set again.
- **Sound:** plays only when a block of a priority project is alerted, so it inherits the
  dedupe, the snooze and D31. The window that alerts (the focused one or the one that
  launched the toast) plays it with a hidden `powershell.exe` and
  `System.Media.SoundPlayer` (`prioritySound`, `PlaySync`). The toast can't use a custom
  `.wav` (S14), so the sound is the same on both channels. `SoundPlayer` doesn't respect
  Windows Do Not Disturb: a priority project plays a sound even if the toast is
  suppressed. It is an accepted consequence.
- **End of turn of a priority project (D41):** with `priorityNotifyOnFinish`, in addition
  to the `notifyOn` states, candidates include sessions of priority projects in `idle`
  with `reason: stop`, no derived state and an `updatedAt` ≤ 10 min old (`isFinishedTurn`
  in `src/core/notify.ts`). They follow the same path as a block: channel by focus,
  dedupe by `state@updatedAt`, snooze, D31 and sound. The alert says "Finished" (plus "N
  background" if tasks remain) and the last answer. Left out: `SessionStart`, `/compact`,
  `idle_prompt` and the derived interruption (D33). A turn that couldn't be alerted within
  10 min (for example, with `toast: false` and no focus) is dropped: the tree already
  shows it. Accepted rare case: a `SessionStart(compact)` on a session `idle` from `Stop`
  refreshes `updatedAt` and alerts again.
- **Cost:** each alert launches a `powershell.exe` of 1 to 2 s (S14, S15), only one per
  block thanks to the dedupe.
- **Implementation:** `scripts/alert.ps1` does both in a single process: it receives on
  stdin `{ toast: { aumid, xml, tag, group } | null, sound: path | null }`, shows the toast
  and then plays the sound. If the toast fails, it exits with 2 without playing. The
  focus, channel, priority, URI and XML logic (built and escaped in TypeScript) lives in
  `src/core/alerts.ts`, without `vscode` and with unit tests; the flow, in
  `src/notifier.ts`.

---

## 8. Navigation between windows

Order of attempts in `focusSession`:

1. **Is it this window?** Compare `session.host.windowId` with this window's `windowId`
   (D18); if missing, `session.host.parentPid` with `process.pid`; if that is missing too,
   `projectDir` with the workspace folders. If it matches, there is nothing to focus:
   show "This session is in the current window".
2. **Choose the target**, from most to least exact:
   1. the `workspaceFile` of the session's window, if `host.windowId` is in the registry
      (D20) and that window is still alive;
   2. the `.code-workspace` of the catalog project the session was associated with
      (§7.2);
   3. `projectDir` (folder).
3. **`code <target>`** (without `-r`) via `child_process`, with an 8 s timeout (measured:
   ~1.3 s at rest; with 3 s, a loaded machine would give false failures). On Windows the
   executable is `code.cmd`, resolved from `vscode.env.appRoot` (`..\..\bin\code.cmd`)
   and, if it doesn't exist, from the PATH (D24). It is launched with a shell or through
   `cmd /c`, with the path quoted. If the workspace or folder is already open, VS Code
   focuses that window; otherwise it opens a new window (S1, S13). It never replaces the
   current workspace.
4. **Fallback.** If the command fails, the folder doesn't exist or there is no CLI on the
   PATH, show a warning with the **Open Here** option → `vscode.openFolder` with
   `forceNewWindow: false`, warning that it replaces the current workspace.

Notes:

- `code -r` is rejected: if the folder isn't open, it opens it in the last active window
  and replaces its workspace.
- `vscode.openFolder` does **not** focus another window: that is why it isn't the main
  path.
- Why the workspace before the folder: if the folder is open inside a `.code-workspace`,
  `code <folder>` is expected not to identify that window and to open another with the
  loose folder (not verified). `code <file>.code-workspace` does focus it (S13).
- If `projectDir` no longer exists, say so and offer to remove the session.
- `VSCODE_IPC_HOOK_CLI` doesn't exist in VS Code 1.147, neither in the integrated terminal
  nor in the extension (S2, S7).
- **Own attribution (D18).** On activation, the extension computes the `windowId` (hash of
  the workspace URI, D21) and publishes it as `PROJECTS_MONITOR_WINDOW` in two ways:
  - `context.environmentVariableCollection.replace(...)`: every integrated terminal of the
    window gets it, and by inheritance so does the `claude` running in them. Terminals
    opened before the extension activated don't have it until they restart.
  - `process.env.PROJECTS_MONITOR_WINDOW = windowId` in the extension host: inherited by
    the `claude.exe` the official extension launches, which runs in the same process. If
    that session started before the extension activated, it doesn't have it.
- Fallback for sessions without `windowId`: `session.host.parentPid` against `process.pid`
  (in official-extension sessions, both are the window's extension host), and then
  `projectDir`.
- In the terminal the PID fallback doesn't work: the chain is `claude.exe` ← shell
  (`powershell.exe`) ← `Code.exe` (pty host, shared by every window). For terminal
  sessions, `PROJECTS_MONITOR_WINDOW` is the only exact attribution.
- `VSCODE_GIT_IPC_HANDLE` (different per window in the terminal) was rejected: it depends
  on the Git extension and on `git.terminalAuthentication`, and isn't always in the
  extension host (it was missing in one official-extension session and present in
  another).
- The `windowId` doesn't change when the window reloads (D21). It changes if the window
  moves to another workspace (for example, *Open in Current Window*): in that case the
  extension reactivates and recomputes the ID; earlier sessions fall back. Empty windows
  use a random UUID and don't survive a reload.

---

## 9. Edge cases

| Case | Expected behavior |
| --- | --- |
| Two sessions in the same project | Two entries under the same project, sorted by urgency |
| Concurrent events of the same session | Serialized by the lock; the newest wins |
| `/clear` | `SessionEnd(clear)` leaves the previous one `ended`; `SessionStart(clear)` registers a new `session_id` |
| Resumed session | `SessionStart(resume)` refreshes `updatedAt` and `host`, state `idle`, keeps `createdAt` if the file exists |
| Esc during a turn | No event (S8); the transcript marker moves it to derived `idle` within ≤ 30 s (D33) |
| Permission approved for a long-running tool | No event arrives on approval and nothing is written to the transcript (verified 2026-11-24 with a 25 s `ping`): the file stays `needs_permission` until `PostToolBatch`, when the tool finishes. The extension shows it as "probably answered" (yellow `bell`) if the window had focus when the request arrived or lost it afterwards (D52) |
| Permission that takes more than ~6 s to approve | `Notification(permission_prompt)` arrives on top of the `PermissionRequest`'s `needs_permission`: it doesn't write (rule 8 of §3.3), so the dedupe key doesn't change and it is alerted once. If approved earlier, Claude Code cancels that notification |
| Permission cancelled (Esc in the dialog) | No event (S8); the transcript marker moves it to derived `idle` within ≤ 30 s (D33) |
| Auto-compact mid-turn | `working` (*Compacting conversation*) and back to `working` (D34) |
| Manual `/compact` | `working` while compacting and `idle` when done |
| Usage limit with auto-resume | `error` (`rate_limit`) → `working` on resume; `needs_answer` if Claude waits for an Enter |
| Block of a session in the focused window | Not alerted (D31) and born "probably answered": see the next row (D52) |
| The request arrives in the window you are working in | Born "probably answered" (yellow `bell`): no alert (D31) and no red bell; the request is visible in the Claude panel (D52) |
| You approve a permission and move to another window | The session shows as "probably answered" (yellow `bell`) until the next event; it doesn't add to the status bar bell (D52) |
| You leave the window without having seen the request | It also becomes "probably answered" and the alert no longer goes out (D31, D52). Accepted risk |
| The request arrives in the focused window with the Claude panel hidden or while you are away from the computer | Born yellow anyway; only the Claude panel remains (D52). Accepted risk |
| You enter the window of a red session (e.g. with **Go**) | Stays red until you answer it or leave the window: gaining focus after the request doesn't count (D52) |
| You return to the window of a "probably answered" session, reload it or close it | Stays that way until the next event: held by the `state\answered\` marker (D52) |
| One window alerts a block from another, you resolve it there without clicking **Go** and come back | The alert already closed when it stopped being current (D53) |
| Several windows alert at once and you don't want to deal with them now | **Dismiss** closes each alert without snoozing the session; otherwise they close by themselves after 10 s with focus (D53) |
| Hooks installed by an earlier version | The focused window offers to update them on activation (D37) |
| Plain-text question at the end of the turn | `idle`, with the question in `lastAssistantMessage` (see §2.4) |
| Background tasks at the end of the turn | `idle · N background` |
| Worktree | Stable `projectDir`; if `cwd` differs, it is shown as a subtitle |
| Subagents | Ignored for the state; a subagent's `Stop` arrives as `SubagentStop` |
| Multi-root | `projectDir` is the folder where that session runs |
| Official Claude extension | Hooks fire the same; window attribution may vary (S7) |
| Claude crash, window closed or extension tab closed | No `SessionEnd` (confirmed in S8 when closing the tab): the process is gone → `ended` on the next check cycle (≤ 60 s) |
| Claude hung with the process alive | `stale` after `staleMinutes` if it was in `working` / `needs_*` |
| Usage limit | `StopFailure` with `error_type: rate_limit` → visible `error` |
| Corrupt or half-written JSON | Ignored and retried; never breaks the view |
| File locked while the extension reads | The reporter retries `File.Replace`; the extension retries the read |
| Several windows with the extension | All read the same directory; only the focused one notifies, with file-based dedupe |
| No VS Code window focused | Windows toast after ≥ 3 s (D39); with `toast: false`, the alert stays pending and goes out as a notification on return (D4) |
| Extension uninstalled without `Uninstall Hooks` | `vscode:uninstall` removes the hooks; if it doesn't run, the reporter keeps writing with no visible effect |
| Session of another user or machine | Doesn't appear (out of scope) |
| A `.code-workspace` is saved, deleted or renamed in the folder | The catalog updates by itself (≤ 150 ms with `fs.watch`, or at the next poll) |
| `.code-workspace` with invalid JSONC | Listed and can be opened; without folders, its sessions fall into **Other** |
| Same folder in two workspaces | The window registry decides; otherwise, the most specific folder and then the name (§7.2) |
| Session in a folder outside every workspace | **Other** group, grouped by `projectDir` |
| Unsaved workspace (`untitled:`) or loose folder open | The window registers with `workspaceFile: null`; navigation by folder |
| `workspacesFolder` missing or empty | Warning with an action to choose another folder; the view works without a catalog |
| Window closed without `deactivate` | Its `state\windows\` entry is purged in the process check (≤ 60 s) |
| Working in the browser, with VS Code open | One toast per block, after ≥ 3 s; it isn't repeated as a notification on return (D39) |
| Quick switch between two VS Code windows | No toast: the 3 s margin absorbs it |
| VS Code fully closed | No toast (the extension isn't running); the alert goes out when VS Code opens (§7.6) |
| Remote window focused (D38) | Doesn't publish to the local registry: counts as "none focused" and a toast may go out. Accepted |
| Windows in Do Not Disturb | The toast is suppressed without the extension knowing; the block stays in the tree and the status bar. A priority project plays its sound anyway (S15) |
| Block of a priority project | One sound per block, in the notification or the toast; snooze silences it (D40) |
| Claude finishes a turn in a priority project | A "Finished" alert with sound, unless the session is in the focused window (D31) or snoozed (D41) |
| VS Code opens with priority sessions `idle` for a while | Only `Stop`s from the last 10 min are alerted (D41) |
| `/clear`, resume, `/compact` or Esc in a priority project | No end-of-turn alert: it isn't a `Stop` (D41) |
| You watch the window while Claude works on that project | Counts once (union, D42) |
| Claude works on A while you are on B | Both projects count (D42) |
| Focused window unused (you left the PC) | The focus span ends at the last activity, once `focusIdleMinutes` is reached (D46) |
| Timer left running by mistake | When stopping it after > 4 h or past midnight, **Stop at…** is offered; it can also be fixed later with `editTimeEntries` (§10.5) |
| Timer running with VS Code closed | Keeps running: it is a stored start time (D47) |
| Esc with VS Code closed | The derived closure is written when the leader sees the session. If a `UserPromptSubmit` arrives first, the interrupted span counts as `working`. Accepted limitation (§10.2) |
| Permission approved for a long-running tool (time tracking) | Stays `needs_permission` and doesn't count as work until `PostToolBatch`. Accepted limitation. In the tree it may show as "probably answered" (D52), but the time doesn't change |
| Background tasks after `Stop` | Don't count: there is no event when they finish (D17) |
| A `.code-workspace` is renamed | Past hours are attributed to the new name (D45); manual entries and the last report date keep the old name, like the priority mark (D40) |
| Remote window (D38) | Doesn't publish local focus: only local Claude and manual time count |
| A span that crosses midnight | Split between the two days, in the local time zone (§10.6) |

---

## 10. Time tracking

Goal: measure **work time per project** without marking anything by hand and account for
those hours, as a replacement for Toggl. Waiting time (`needs_*`) isn't measured: waiting
isn't work (D42).

### 10.1 Model

| Source | What it measures | How |
| --- | --- | --- |
| **Claude** | Spans with some session of the project in `working`, even if you aren't looking | Automatic (§10.2) |
| **Focus** | Spans with the project's window focused and in use: reading, reviewing, writing | Automatic, with an inactivity cutoff (§10.4) |
| **Manual** | Work outside VS Code (meetings, browser, calls) or unrecorded time | Timer or an entry with start and end (§10.5) |

- A project's **work time** in a period = length of the **union** of the spans of the
  three sources (D42). If two sessions of the same project work at once, it counts once.
  Watching Claude work also counts once.
- Spans overlap between projects: with Claude working on two projects while you are on a
  third, all three add up.
- `needs_*`, `idle`, `error` and `stale` don't count. If you are at the window answering a
  permission, focus adds that time.
- A project's daily total can be less than the sum of the three sources. The breakdown by
  source is shown for reference only (§10.6).

### 10.2 Claude history

**Reporter (D43).** Inside the per-session lock, after replacing the session file, if the
resulting `state` differs from the stored one (or there was no file) or if the event is
`UserPromptSubmit`, it appends a line to `time\claude\<session_id>.jsonl`. It uses
`[IO.File]::AppendAllText` with UTF-8 without BOM and creates the folder if it doesn't
exist:

```json
{"v":1,"at":"2026-11-26T14:07:43.9812345Z","state":"working","reason":null,"event":"UserPromptSubmit","projectDir":"C:\\...\\projects-monitor","windowId":"3f2b…"}
```

- `at` is the event's `updatedAt` (§3.3, rule 1). Since the reporter discards events older
  than the stored state, a session's lines stay in order.
- `message`, `lastAssistantMessage` or anything that comes from the prompt are never
  written.
- Events that don't write the session file (§5) don't write to the history either.
  `SessionEnd` adds its line: one more write, within D8's budget.
- If the line can't be appended, it is logged in debug mode and the event goes on. The
  current state takes priority over the history.
- Details fixed in the implementation (`Add-History` in `reporter.ps1`): the line is
  serialized with `ConvertTo-Json -Compress` (one object per line, keys in the order of
  the example) and ends in LF. A corrupt session file counts as "there was no file". If
  the append collides with a reader (`IOException`), it retries up to 3 times every
  20 ms. On `SessionEnd`, `projectDir` and `windowId` come from the session file (the
  reporter doesn't recompute them, §5).

**Spans.** For each session, the reporter's lines and the derived ones (D44) are merged in
`at` order. A Claude span starts at a `working` line and ends at the first line with
another state. Derived closures (D44) are merged as one more line, so a span they close
is no longer open. A span that is still open:
- if the session is alive and in `working` (snapshot + `liveness.json`, no derived state),
  ends *now*;
- if the snapshot has another state with an `updatedAt` later than the start (the line
  was lost), ends at that `updatedAt`;
- otherwise, ends at `max(start, updatedAt) + staleMinutes`, not later than *now*, with the
  snapshot's `updatedAt` if it is still `working`. It is the `stale` rule (§3.1), which
  doesn't count (D42). It counts from `updatedAt` and not from the start because in a long
  turn without state changes `updatedAt` advances but the history isn't written: counting
  from the start, the span would be cut too early. Without a snapshot (purged session), it
  counts from the start. A dead process or an interruption the leader hasn't closed yet
  falls into this case until the derived closure appears (≤ 60 s).

**Derived closures (D44).** The leader, in its 60 s cycle, appends to
`time\derived\<session_id>.jsonl`:
- `{"v":1,"at":<marker timestamp>,"state":"idle","reason":"interrupted","derived":true}`
  when D33 detects an interruption in a `working` / `needs_*` session;
- `{"v":1,"at":<time>,"state":"ended","reason":"dead","derived":true}` when it sees the
  process of a session that wasn't `ended` dead. `<time>` is the transcript's `mtime`,
  bounded between the session's `updatedAt` (which is ≥ the history's last `at`) and
  `deadSince`; if there is no transcript, it is `deadSince`.

Each closure is written only once per session `updatedAt` (the file is read before
appending). For that, each line also carries `"updatedAt"`, that of the session it
belongs to: the key is `reason` + `updatedAt` (`src/core/timeClosures.ts`). Limitation: if
the Esc happens with VS Code closed and the next `UserPromptSubmit` arrives before the
leader sees it, the interrupted span counts as `working`.

### 10.3 Project attribution (D45)

- Each window, when it registers (D20), adds or updates its `windowId` → `workspaceFile`
  pair in `time\windows.json` (atomic write; `untitled` and loose folders store
  `folders`):
  `{ "version": 1, "windows": { "<windowId>": { "workspaceFile": "…" | null, "folders": ["…"], "updatedAt": "…" } } }`.
  It only writes if the entry changed (not on every focus change). It re-reads and writes
  inside `time\windows.lock`, the same `wx` lock as `manual.json` (§10.5,
  `src/core/fileLock.ts`). Without a lock, a window that read earlier could overwrite the
  entry another one had just confirmed; re-reading after writing wasn't enough. If the
  lock is still taken after 3 s, it doesn't write and retries on the window's next
  registration (`src/core/windowsMap.ts`).
- An unreadable `windows.json` (invalid JSON, or `windows` that isn't an object) or one
  from a later version (§4.4) is never rewritten: the other windows' mappings, which
  can't be rebuilt, would be lost. The window warns once per session, with **Open File**,
  and retries on every registration; it writes again when the file is fixed or deleted.
  On rewrite, entries and keys it doesn't understand are kept. Reading to attribute hours
  stays tolerant (`parseWindowsMap`).
- For a Claude span, §7.2 applies step by step: `windowId` in `windows.json` with a catalog
  `.code-workspace`; otherwise, `projectDir` against the catalog folders; otherwise,
  **Other** by `projectDir`.
- A focus span is attributed by its window's `workspaceFile` and, if it has none, by its
  folders, with the same rules.
- The project key is the UI name (§7.2), case-insensitive, like `priorityProjects`. Manual
  entries and `reports.json` use it.
- Details:
  - **Other** is named after the last folder of `projectDir`, like the reporter's
    `projectName` (`Split-Path -Leaf`). Two loose folders with the same name add up in the
    same project: the key is the name, as in manual entries. A line without `projectDir`
    goes to "Unknown project".
  - A focus span without a catalog `workspaceFile` tries its folders in order, each with
    the most-specific-folder rule (§7.2, step 2); the first that falls in the catalog
    wins. If none does, it goes to **Other** by the first folder. A span without folders
    (empty window) isn't counted.
  - Without a catalog (`workspacesFolder` not configured) everything goes to **Other**,
    like the tree.
  - To attribute a Claude span, the `windowId` and `projectDir` of its `working` line are
    used.

### 10.4 Focus clock (D46)

- A span opens when the window gains focus **and** there is activity. It closes on focus
  loss, in `deactivate`, on workspace change or after `focusIdleMinutes` without activity.
  In that last case it ends at the last activity.
- **Activity signals** (S16):
  - `window.state.active` (`onDidChangeWindowState`). Becomes `true` with the first input
    to the workbench (editor, tabs, terminal, keyboard) and `false` about 45 s after the
    last. While `true`, `lastActiveAt` = *now*. On becoming `false`,
    `lastActiveAt` = max(`lastActiveAt`, *now* − 45 s).
  - Hook events of sessions attributed to this window: `UserPromptSubmit` and exits from
    `needs_*`. They cover the Claude panel: it is a webview and its activity doesn't move
    `active`.
  - Editor events aren't used: they come from the same input that already moves `active`.
- On regaining focus, the span opens only with `active: true`. Returning to the window
  isn't enough: the first input is needed. While Claude works in the focused window,
  inactivity doesn't matter: the union already counts that span.
- Every 60 s, with a span open, the window rewrites `<windowId>.open.json` with
  `{start, lastActiveAt, workspaceFile, folders}`. When the span closes it appends to
  `<windowId>.jsonl` the line `{"v":1,"start":…,"end":…,"workspaceFile":…,"folders":[…]}`
  and deletes the `.open.json`.
- Recovery: an `.open.json` whose window is no longer alive (or the window's own, on
  activation) is closed at its `lastActiveAt`.
- With `focusTracking: false` nothing is recorded. Remote windows (D38) don't publish
  focus.
- Details fixed in the implementation (`src/core/focusClock.ts`, `src/focusTracker.ts`):
  - The `.open.json` is written when the span opens and then every 60 s. The leader only
    recovers those of windows that aren't alive in `liveness.json` **and** weren't renewed
    in 3 min; never its own.
  - A hook opens the span if the window has focus, even if `active` is `false`. Hook
    activity is taken from store changes; the first snapshot (events before activation)
    doesn't count.
  - On workspace change the span closes and, if there is still focus and activity,
    another opens with the new folders.
  - Losing focus or deactivating after the inactivity limit also ends at the last
    activity. Zero-length spans are discarded.
  - In `deactivate` the closure is written synchronously (VS Code doesn't wait for
    promises).

### 10.5 Manual time (D47)

**Data.** `time\manual.json`:

```json
{
  "version": 1,
  "entries": [
    { "id": "6f1c…", "project": "acme-store", "start": "2026-11-26T13:00:00.000Z",
      "end": "2026-11-26T14:30:00.000Z", "note": "Client call",
      "createdAt": "…", "updatedAt": "…" },
    { "id": "a93e…", "project": "globex", "start": "2026-11-26T15:10:00.000Z",
      "end": null, "note": null, "createdAt": "…", "updatedAt": "…" }
  ]
}
```

- `end: null` is a running timer. There can be several, at most one per project
  (case-insensitive).
- Every write: take `manual.lock` with `wx` (if it is older than 10 s it is considered
  abandoned), re-read, modify, write with tmp + rename and release the lock.
- `note` is optional and written by the user. It isn't a prompt.

**Interface.**
- **Timer.** Inline action `$(play)` on each project in the tree (`$(debug-stop)` on running
  ones) and `startTimer` / `stopTimer` in the palette, with the projects QuickPick.
  Starting one doesn't stop other projects' timers. With one running, a status bar item
  shows `$(watch) <project> 1:23` and clicking it stops it; with several, it shows
  `$(watch) 2 timers`, the tooltip lists each project with its counter and clicking asks
  which one to stop. Each project with a timer shows the yellow `watch` icon (D50) and
  `1:23` in its `description`. `stopTimer` from a node stops that project's timer; from
  the palette, the only one or the chosen one.
- **Stop.** If it has run for more than 4 h or crossed midnight, a QuickPick offers **Stop
  now (5h 12m)** or **Stop at…** (end time). It is the forgotten-timer case.
- **Add** (`addTimeEntry`, also in the project context menu): project, start, end and an
  optional note. Format `YYYY-MM-DD HH:mm` or `HH:mm` (today), in local time. Validation:
  end > start, nothing in the future and a warning if the span exceeds 12 h.
- **Edit** (`editTimeEntries`): project → QuickPick with its entries, newest to oldest
  (date, time range, duration, note) → **Edit start**, **Edit end**, **Edit note**,
  **Change project** or **Delete** (with confirmation). The running timer can be edited
  too (start and note).
- Two overlapping manual entries of the same project aren't an error: the union doesn't
  count them twice.

**Details fixed in the implementation** (`src/core/manualTime.ts`, `src/timerCommands.ts`):
- **Projects to choose from:** the catalog ones, the **Other** folders in view (without a
  catalog, the folders with sessions) and those that already have entries. No free-form
  name is typed. Tree actions (inline and context menu) are on catalog projects and on
  folders, like `togglePriority`. The view's `…` menu has **Start Timer** (always), **Stop
  Timer** (with one running), **Add Time Entry…**, **Edit Time Entries…** and **Show Time
  Report**. From a tree node, the node's project is used. From the palette and the `…`
  menu it always asks: VS Code passes the selected node to `view/title` actions, so the
  menu uses aliases (`projectsMonitor.viewMenu.*`, hidden from the palette) that discard
  it. In the project QuickPicks the current window's project comes first (marked **this
  window**), then those with a running timer and the rest in their order
  (`orderProjectChoices`).
- **`HH:mm`:** in an entry's start it is today. In an end (entry, **Edit end**, **Stop
  at…**) it is the start's day or, if that isn't later, the next day: an end of `01:30`
  for a span that started at 23:00 crosses midnight. In **Edit start** it is the current
  start's day. The input boxes validate as you type and show the resolved date and the
  duration. More than 12 h is a warning accepted with Enter.
- **Nothing in the future:** start and end ≤ *now*.
- **Timer:** stopped with less than a minute, it is discarded (started by mistake).
  Starting a project that already has one running only warns (also if another window
  started it between the read and the lock). Stopping one another window already stopped
  warns and changes nothing. A running timer supports **Edit start**, **Edit note**,
  **Change project** (not to a project that already has another running) and **Delete**
  (discard it), but not **Edit end**: it gets stopped.
- **File:** an unreadable `manual.json` or one from a later version is never rewritten
  (§4.4); a warning offers **Open File**. Entries it doesn't understand are kept as they
  are. Notes are stored on one line.
- **Lock** (`src/core/fileLock.ts`, shared with `windows.json`, §10.3): when creating it,
  `EPERM`, `EBUSY` and `EACCES` also count as taken (Windows gives `EPERM` while another
  window is deleting it). It waits up to 3 s and, if still taken, warns without writing.
  Each change is applied on what was just read, by `id`: if another window deleted or
  changed the entry, it warns and doesn't save.
- **Across windows:** `fs.watch` on `time\` and a re-read every 15 s, which also advances
  the counter. The context key `projectsMonitor.timerRunning` (some timer running)
  enables `stopTimer`.

### 10.6 Report (D48)

`showTimeReport` (palette, project context menu and the view's `…` menu) opens a webview,
a single reused one:

- **Controls:** project (catalog plus **Other** folders with data), **From** and **To**
  (`<input type="date">`). If the project has a saved report, **From** is the day after
  its `lastEnd`; otherwise, the first day of the month. **To** is today.
- **Content:** project name, range, **Total hours** (`82.43 h`, two decimals, and also
  `82:26`), a daily bar chart with the hours label above each bar (weekly if the range
  exceeds 31 days) and a daily table with date and hours for the days with hours. Each
  bar's tooltip and the table's optional columns show the Claude / focus / manual
  breakdown.
- **Days:** the machine's local time zone. Spans that cross midnight are split.
- **Export CSV:** save dialog. Columns: `date,total_hours,claude_hours,focus_hours,manual_hours`,
  plus a final row with the total. Comma as separator, decimal point and UTF-8 without
  BOM. On export, `lastEnd` = **To** is stored.
- **Mark as Reported:** stores `lastEnd` without exporting.
- **Copy as Image** (D55): copies to the clipboard a PNG to paste into WhatsApp or an
  email, with project, range, total (`82.43 h` and `82:26`) and chart. Never the table,
  the breakdown, "Last reported…" or the unreadable-files warning. Fixed colors (white
  background, dark text, blue bars) and `Segoe UI`, independent of the theme. 800 px
  wide (more if the bars don't fit, with the same bar widths as on screen), at ×2 scale.
  Disabled with an invalid range; with a range without hours it copies anyway. When done
  it says whether it copied or the error. It doesn't mark the report.
- `time\reports.json`: `{ "version": 1, "projects": { "<project>": { "lastEnd": "2026-11-22", "reportedAt": "…" } } }`.
- **Webview:** strict CSP (`default-src 'none'`, styles and scripts only with a nonce,
  `img-src blob:` only to draw the **Copy as Image** picture), no external resources and
  colors from the theme tokens (`--vscode-charts-*`). The HTML and the SVG are generated in
  `core/` and the webview only shows them and sends messages (control changes, export,
  mark).

**Details:**
- **Reading:** each computation reads every file in `time\claude\`, `time\derived\` and
  `time\focus\`, with no index or cache. With D49's retention it is a few MB; if it gets
  heavy, it can be filtered by `mtime`. Invalid or truncated lines are ignored.
- **Open focus:** an `.open.json` counts up to its `lastActiveAt` (at most 60 s behind,
  also for the window's own).
- **Breakdown:** each source is the union of its own spans in the project and the day. The
  three can add up to more than the total (§10.1).
- **Project selector:** every catalog project (also remote ones and those without data),
  plus any other name with spans in the logs or with manual entries, without repeats
  (case-insensitive). From the tree it opens on that project; from the palette, on the
  current window's if it is in the catalog and, otherwise, on the first.
- **Range:** the default **From** is min(day after `lastEnd`, today): a project reported
  up to today opens with today's range instead of an inverted one. With **From** > **To**
  the webview warns and disables **Export CSV** and **Mark as Reported**.
- **Weeks:** with more than 31 days (counting both ends), bars are per Monday-to-Sunday
  week, clipped to the range; the label is the first day of the week within the range.
  The table and the CSV stay daily.
- **Updates:** recomputed when a control changes and with a **Refresh** button; it doesn't
  update by itself.
- **`reports.json`:** written with `time\reports.lock` (the same `fileLock` as §10.3 and
  §10.5) and tmp + rename. Unreadable or from a later version, it is never rewritten
  (§4.4) and a warning offers **Open File**. The key is the project name; if there was
  already an entry with a different capitalization, it is replaced.
- **CSV:** suggested name `<project>_<from>_<to>.csv`, dates `YYYY-MM-DD`, CRLF line
  endings (RFC 4180) and the final row with `total` in the `date` column. `lastEnd` is
  stored only if the file was written successfully.
- **Days without hours:** the chart shows every day (or week) in the range; the table and
  the CSV, only the days with hours.
- **Rounding:** each day is rounded to two decimals and **Total hours** (and the CSV's
  `total` row) is the sum of the already-rounded days, so the CSV column adds up. Same for
  each breakdown column. `82:26` comes from the same rounded minutes. It isn't billing
  rounding (§10.9): only how it is displayed.
- **`lastEnd` never goes back:** on export or mark, max(current `lastEnd`, **To**) is
  stored. Re-exporting an old period (a client who asks for it again) doesn't make the
  next report include already-billed days.

### 10.7 Retention (D49)

In the purge cycle (D32), the leader deletes the files in `time\claude\`,
`time\derived\` and `time\focus\` whose last modification is older than
`timeRetentionDays`, and orphan `.open.json` files older than one day. Purging a session
(§4.3) does **not** delete its history. `.open.json` files older than one day and
abandoned `.tmp` files (older than 10 min, in `time\` and its subfolders) are deleted
even if `timeRetentionDays` is `0` (`src/core/timeRetention.ts`). The time cycle
(closures, abandoned focus spans and retention) runs before the session purge and, if it
fails, doesn't stop it.

### 10.8 Implementation

- `scripts/reporter.ps1`: appends the line to the history (§10.2).
- `src/core/timeTracking.ts`: log reading, spans per source, closures, union per project
  and split by day. No `vscode`; with unit tests for union, overlap, midnight, open spans,
  derived closures and attribution. The flow is `loadTimeLogs` (files → lines) →
  `buildSpans` (lines → spans with a project, with the current views for the open ones) →
  `projectDays` (a project and a range → hours per day, with the empty days, total and
  breakdown). `time\derived\` lines only close spans, never open them; at equal `at`, the
  closure goes before a `working` line. Lines with `v` > 1 are ignored (§4.4). The running
  timer counts up to *now*; no span goes past *now*. The most-specific-folder rule is
  `projectForFolder` (`catalog.ts`), the same one `associate` uses. Days are computed with
  local midnights (`new Date(y, m, d)`), not with fixed 24 h.
- `src/core/manualTime.ts`: model, time parsing, validation and editing.
- `src/core/report.ts`: aggregation by day or week, SVG, webview HTML and CSV. Hours are
  stored in integer hundredths (each day is rounded once and weeks, totals and `h:mm` add
  those integers, with no floating-point errors). The chart has a single series (the
  total), without a legend: the title names it. Color `--vscode-charts-blue`, bars with
  rounded top corners, a value above each bar with hours, a date label (`MM-DD`) every as
  many bars as needed to stay under 16, and a full-height hover zone with the breakdown in
  `<title>`. It is drawn at its natural width (30 px per day, 44 per week, minimum 480)
  and only shrinks if it doesn't fit. Colors go in classes: the CSP doesn't allow `style`
  attributes. The table breakdown is shown or hidden in the webview without re-rendering,
  and the webview reports the change for the next render. The webview sends `change`
  (project and dates), `refresh`, `export`, `mark` and `breakdown`;
  `parseReportMessage` discards any other message.
- `src/core/reportsFile.ts`: `reports.json` (tolerant read for the default range,
  `markReported` with a lock), like `windowsMap.ts`.
- `src/reportPanel.ts`:
  - Each render re-reads everything (logs, `windows.json`, `reports.json`) and builds the
    page again; if several messages arrive in a row, only the last render is applied.
  - Changing the project in the selector applies that project's default range (its
    **From** depends on its last report); changing a date keeps the project.
  - From the palette, the window's project is computed with the focus rule (§10.3,
    `projectForFocus`) and only used if it is in the selector.
  - The breakdown state and the folder of the last CSV are remembered in `globalState`.
    The first time the dialog suggests `Documents`.
  - After exporting or marking, a message confirms the day the next report starts. If the
    CSV was saved but `reports.json` wasn't, it warns that the next report will start on
    the same day.
- `src/focusTracker.ts`, `src/timerCommands.ts`, `src/reportPanel.ts`: VS Code
  integration. UI texts go in `strings.ts` (D36).

### 10.9 Out of scope

Sending to or importing from Toggl (no network); rates, amounts and separate billable
hours; rounding hours; multi-project reports; tags or tasks within a project; editing
automatic spans (they are compensated with manual time); rebuilding past history from the
transcripts.
