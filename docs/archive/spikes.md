# Spike results

> **Archived.** These are the spikes (S1–S18) that validated the design assumptions
> before and during development. The spike scripts in `scripts/spikes/` cited below were
> removed from the tree; they remain in the history of the original private repository.
> The corrections they led to are already applied in [`../architecture.md`](../architecture.md)
> and [`../decisions.md`](../decisions.md). Section numbers (§N.M) refer to
> `architecture.md`.

## Index

S1–S13 were resolved in Phase 0; S14 and S15 in Phase 4 (2026-11-24); S16 in Phase 5
(2026-11-26); S17 and S18 in usage adjustments 5 and 6 (2026-11-28).

| ID | Question | How | Acceptance criterion |
| --- | --- | --- | --- |
| S1 | Does `code <folder>` (without `-r`) focus the window that already has that folder, and open a new one if it isn't open? | Open the folder in one window and run the command from another; repeat with a folder that isn't open | Focuses the existing window; with a folder that isn't open, opens a new one without replacing any |
| S2 | Does `VSCODE_IPC_HOOK_CLI` exist in the integrated terminal and is it unique per window? | A script that prints it from two windows | Different, stable values per window |
| S3 | Does `async: true` on `PermissionRequest` and `PreToolUse` alter the permission prompt or the question? | Configure the hooks and ask for a tool that needs approval and an `AskUserQuestion` | The dialog appears as usual and the reporter writes the state |
| S4 | Does the exec form with `powershell.exe` + `args` + `async` work on Windows, with paths containing spaces and accents? | Install in a path with spaces and `ñ`; send a prompt with accents and emoji | The session file is written correctly and the text arrives intact |
| S5 | Does a matcher with an `a\|b\|c` list work for `notification_type`? | Fire two different types and check which arrive | Only the listed types arrive (if not, the reporter's filter is enough; not blocking) |
| S6 | Is `fs.watch` on the directory reliable on Windows with `File.Replace`? | 100 atomic writes in a row | All are detected (or polling kicks in as a fallback) |
| S7 | Does the official Claude Code extension fire hooks with the same `cwd` and environment? | Run a session from the official panel | The `projectDir` and `host` fields are usable |
| S8 | Which events arrive when interrupting a turn with Esc and when cancelling a permission dialog? Is `idle_prompt` emitted while a dialog is open? | A hook that logs every event; interrupt, cancel and leave a permission open for more than 60 s | It is settled whether rule 4 of §3.3 is relaxed and whether an event must be added |
| S9 | Does `AskUserQuestion` also fire `PermissionRequest` or `Notification`? In what order? | A hook that logs every event during an `AskUserQuestion` | The final state is `needs_answer`; which event prevails is documented |
| S10 | Do the events, fields and types used (`PostToolBatch`, `StopFailure`, `agent_needs_input`, `background_tasks`, `session_crons`, exec form with `args`) exist in the installed version? | Check against the hooks documentation and with a hook that logs the raw input | Every name in §2.1 and §6 is confirmed or replaced/removed |
| S11 | Is the reporter process's parent the Claude Code process, or is there an intermediary (shell, `cmd`)? How much does resolving it cost? | Log the parent chain with `Win32_Process` from the reporter | The session's stable PID is identified and the cost is < 1 s (it is `async`) |
| S12 | Does each `powershell.exe` process launched by a hook open a visible console window? | Fire several events and observe | No window appears (if one does, evaluate `-WindowStyle Hidden` or a launcher) |
| S13 | Does `code <file>.code-workspace` focus the window that already has that workspace open? | Open a workspace in one window and run the command from another | Focuses the existing window without opening another ✅ |
| S14 | Does PowerShell 5.1 show a toast via WinRT without modules? With which AppUserModelID (PowerShell's or `Microsoft.VisualStudioCode`)? Does a click with `activationType="protocol"` and `vscode://local.claude-monitor/…` focus VS Code and reach the `registerUriHandler`? | A test script launched from the extension host, with VS Code unfocused and with Do Not Disturb on and off | The toast appears without a console window in < 2 s and the click focuses the session's window ✅ (1.1–2.3 s; accepted) |
| S15 | Does `System.Media.SoundPlayer` from a hidden `powershell.exe` launched by the extension play without opening a console? Which `.wav` in `%WINDIR%\Media` is subtle and exists on Windows 10 and 11? | Play several candidates from the extension host | It plays with no visible window, with latency < 1 s; the `prioritySound` default is chosen ✅ (0.75–1.2 s; accepted) |
| S16 | Does `vscode.window.state.active` exist with `engines ^1.90`? Does it change with activity inside the official Claude extension's webview (typing, scrolling) and in the integrated terminal? How long until it becomes `false`? | A test extension that logs `onDidChangeWindowState` and editor events while using the Claude panel, the terminal and a file, and while leaving the window idle | It is settled which activity signals D46 uses and the `focusIdleMinutes` default. If the Claude panel generates no signal, the window's hook events compensate (§10.4) ✅ (`active` exists; drops ~45 s after the last input; the Claude panel probably doesn't count; default 10 min) |
| S17 | Usage adjustment 5. Can a `withProgress` alert in `Notification` replace `showInformationMessage`? Do `command:` links with arguments run the command? Can the animated bar be avoided? Does resolving the promise also remove it from the notification center? | A test extension with an alert of each kind, switching windows before it closes | The alert mechanism is decided ✅ (the links work; with `increment: 100` there is no bar; once closed there is no trace; without `cancellable` it doesn't hide by itself) |
| S18 | Usage adjustment 6. Can the webview write a PNG to the clipboard with `navigator.clipboard.write` + `ClipboardItem('image/png')`? Must the `Blob` be passed as a promise inside the click, or can it be awaited first? Is an SVG loaded as `blob:` with `img-src blob:` drawn on the canvas without tainting it? Does it paste well into WhatsApp and an email? | A test extension (`scripts/spikes/s18-clipboard-image/`) with variants A (promise), B (await) and C (save through the extension) | A copy variant works and the image pastes legibly; if none does, C is used ✅ (all three work, B too; A is used; the `blob:` SVG doesn't taint the canvas) |

---

# Phase 0 — S1 to S13

Each result states the environment in which it was observed.

**Environment:** Windows 11, VS Code 1.147.0, official Claude Code extension 2.1.329
(`CLAUDE_CODE_ENTRYPOINT=claude-vscode`), Windows PowerShell 5.1.26100, Node 24.19.

## Tools

| File | Use |
| --- | --- |
| `scripts/spikes/log-event.ps1` | Raw logger: one JSON per event in `%USERPROFILE%\.claude\projects-monitor-spike\events\` with the input (without `prompt`), environment, parent chain, timings and console window |
| `scripts/spikes/install-spike-hooks.js` | Registers the logger on 17 events, in **this project's** `.claude/settings.local.json` (doesn't touch the global `settings.json`). `--remove` removes it |
| `scripts/spikes/timeline.js` | Timeline of the recorded events (`--clear` deletes them) |
| `scripts/spikes/s6-fswatch.js` | Automatic test of `fs.watch` + `File.Replace` |

The logger is installed in `...\projects-monitor-spike\ruta con ñ\` on purpose (S4).
Hooks reload on the fly: the session didn't need a restart.

## Summary

| ID | Status | Result |
| --- | --- | --- |
| S1 | ✅ | `code <folder>` focuses the window that already has it open; if it isn't open, it opens a new window. D1 stands |
| S2 | ❌ → D18 | `VSCODE_IPC_HOOK_CLI` doesn't exist in VS Code 1.147, neither in the integrated terminal nor in the extension. Replaced by our own variable, `CLAUDE_MONITOR_WINDOW` (D18; later renamed `PROJECTS_MONITOR_WINDOW`, D56) |
| S3 | ✅ | Permission and `AskUserQuestion` dialogs appear as usual with `async` hooks, in the extension and in the CLI |
| S4 | ✅ | The exec form with spaces and `ñ` in the path works; UTF-8 stdin keeps accents, emoji and CJK; no stdout, no BOM |
| S5 | ✅ docs | A matcher with only letters, `_` and `\|` is an exact list. The filter in the reporter stays |
| S6 | ✅ | `fs.watch` detects every final write. Finding: `File.Replace` with `$null` fails in PS 5.1 |
| S7 | ✅ | Extension and CLI emit the same events. Minor differences: `model` and the `permission_prompt` text (see details) |
| S8 | ✅ → D8 | Esc in a turn or in a permission **emits no event**, but it is marked in the transcript. `idle_prompt` never appeared. An `async` `SessionEnd` dies on exit; synchronous works |
| S9 | ✅ | `AskUserQuestion` fires `PreToolUse` → `PermissionRequest` → `Notification(permission_prompt)`, the same in the extension and the CLI |
| S10 | ✅ with changes | See corrections below |
| S11 | ✅ | The direct parent is `claude.exe`; Claude also exports `CLAUDE_PID` |
| S12 | ✅ | `GetConsoleWindow() = 0` in every process, extension and CLI: there is no console |
| S13 | ✅ | `code <file>.code-workspace` focuses the window that already has that workspace open (D1, D19). Manual test, 2026-11-22 |

## Details

### S3 — `async` doesn't alter the dialogs

Dozens of `PermissionRequest`s (Bash, Write, PowerShell) and an `AskUserQuestion`: every
dialog appeared and was answered normally, and the logger recorded each event. Repeated
in the terminal CLI with the same result (see "CLI in the integrated terminal").

### S4 — Paths and encoding

- Exec form `powershell.exe` + `args` + `-File "C:\...\ruta con ñ\log-event.ps1"`: works
  both when launched by Claude Code and by `child_process.spawn` without a shell.
- Input `Acentos áéíóú ñÑ ¿¡ emoji 🦤🚀 中文` on stdin → read identically with the explicit
  UTF-8 `StreamReader`. The file is written without BOM and the script emits nothing on
  stdout.

### S6 — `fs.watch` and atomic writes

| Scenario | Events per write | Final content seen | Result |
| --- | --- | --- | --- |
| 100 writes, 5 files, no pause | ~3 per `.json` + ~9 for `.tmp` | yes | PASS |
| 100 writes, 1 file, no pause | ~3 | yes | PASS |
| 100 writes, 10 files, 20 ms | ~3 | yes | PASS |

- Each `File.Replace` generates ~3 events on the `.json` and many more on the `.tmp`: the
  debounce and the `*.tmp` filter are necessary, not optional.
- **Finding:** `[IO.File]::Replace($tmp, $dst, $null)` fails in PS 5.1 with *"The path is
  not of a legal form"*: PowerShell turns `$null` into `""` when passing it to a `string`
  parameter. `[NullString]::Value` must be used.

### S7 — Official Claude Code extension

- Hooks fire with the same payload; `cwd` and `CLAUDE_PROJECT_DIR` are correct.
- `TERM_PROGRAM=vscode`, but there is **no** `VSCODE_IPC_HOOK_CLI` (there is no integrated
  terminal). `VSCODE_IPC_HOOK` is `...-main-sock`: the main process socket, shared by every
  window, useless for attribution. `VSCODE_PID` is the main process (also shared).
- Observed chain: `powershell.exe` → `claude.exe` → `Code.exe --type=utility
  --utility-sub-type=node.mojom.NodeService` (the window's extension host) → `Code.exe`
  (main). **Hypothesis for Phase 2:** `claudePid`'s parent is the window's extension host,
  and the extension knows it as `process.pid`. It is the attribution fallback for
  extension sessions; the main path, in the extension and the terminal, is
  `CLAUDE_MONITOR_WINDOW` (D18).

### S8 — Interruptions

- The previous session ended with a pending PowerShell permission: neither `SessionEnd`
  nor `Stop` arrived. On resuming it, `SessionStart(resume)` brought the **same
  `session_id`** with **another `CLAUDE_PID`** (24184 → 20680). Confirms D15 and that
  `claudePid`/`claudeStartedAt` must be recomputed on `SessionStart`.
- `SessionStart(resume)` brought neither `model` nor `session_title`; `SessionStart(startup)`
  in the extension didn't bring `model` either.

Manual tests in a second extension session (`c4a648a4`, same window):

```
17:26:10  SessionStart       startup
17:26:23  UserPromptSubmit
17:26:26  PreToolUse         Bash
17:26:27  PostToolUse        Bash
17:26:27  PostToolBatch                          ← (a) Esc mid-turn: nothing else arrives, not even Stop
17:27:23  UserPromptSubmit
17:27:25  PreToolUse         Bash
17:27:26  PermissionRequest  Bash
17:27:32  Notification       permission_prompt   ← (b) Esc in the dialog: nothing arrives (no PermissionDenied,
                                                    no PostToolUseFailure, no Stop)
17:28:36  UserPromptSubmit
17:28:38  PreToolUse         Bash
17:28:38  PermissionRequest  Bash
17:28:44  Notification       permission_prompt   ← (c) permission open > 60 s: no idle_prompt arrives
```

Conclusions:

- **(a) and (b)** confirm rule 6 of §3.3: the session stays in `working` or
  `needs_permission` until the next `UserPromptSubmit` (which indeed fixed it in both
  cases). Case (b) is the most annoying: a false permission alarm that persists. Proposed
  mitigation for Phase 3: if a session has been in `needs_*` for a while and the
  transcript (`transcript_path`) was modified after `updatedAt` with an interruption
  marker, move it to `idle`. Requires validating the transcript format.
- **(c)** `idle_prompt` was never emitted in the extension: neither with a permission open
  nor with the main session idle for two hours. Rule 4 of §3.3 stays in its strict form
  (never downgrades `needs_*`), and `idle` keeps coming from `Stop`.
- **(d)** `/exit` doesn't exist in the extension. On **closing the tab** of the test
  session, the `claude.exe` process (PID 5800) ended and **no `SessionEnd` was recorded**.
  It is unknown whether the hook wasn't launched or was killed before writing (the logger
  takes longer than the 1.5 s budget); the logger now writes an `.early` marker as soon
  as it reads stdin, to tell them apart in the next test. Design conclusion: in the
  extension `SessionEnd` can't be relied on; `ended` comes from the PID check (D15).
- **Asynchronous vs. synchronous `SessionEnd`** (`claude -p --model haiku` sessions launched
  from the main session, with the `.early` marker already active):

  | Configuration | Result |
  | --- | --- |
  | `async: true` | The `.early` marker appears but not the full record: the hook **is launched and killed** when Claude closes |
  | `async: false`, `timeout: 5` | Full record, `reason: other`; startup 268 ms + work 583 ms |

  → D8 changes: `SessionEnd` goes synchronous and the reporter does the minimum on that
  event. In `-p`, `UserPromptSubmit` and `Stop` didn't arrive either (`async` ones cancelled
  on exit); in interactive sessions they do, so it doesn't matter.
- **Interruption marker in the transcript:** the test session's transcript has
  `[Request interrupted by user]` (×2, Esc in the turn) and `[Request interrupted by user
  for tool use]` (×3, Esc in a dialog). Makes the Phase 3 mitigation viable for (a) and
  (b).
- Both sessions of the window have the same parent (`Code.exe` 15268, the extension host):
  supports D18's `parentPid` fallback.
- `TERM_PROGRAM` was missing in the test session (it was present in the other):
  `host.termProgram` is informational only.

Side finding: the extension launches a suggestions subagent whose `SubagentStop` carries
the **next prompt suggested to the user** in `last_assistant_message` (e.g. *"commit the
Phase 0 work"*). Another reason not to listen to `SubagentStop` (§2.2).

### S9 — `AskUserQuestion`

Observed sequence (start time of each process):

```
14:42:24.4806  PreToolUse         AskUserQuestion
14:42:24.5069  PermissionRequest  AskUserQuestion
14:42:30.5018  Notification       permission_prompt  "Claude needs your permission to use AskUserQuestion"
14:42:57.8487  PostToolUse        AskUserQuestion
14:42:57.8787  PostToolBatch
```

No `elicitation_dialog` arrived. Rule adopted: `PermissionRequest` with `tool_name` in
`AskUserQuestion|ExitPlanMode` → `needs_answer`; `Notification(permission_prompt)` doesn't
downgrade a `needs_answer` to `needs_permission`.

### S10 — Check against the hooks documentation

Confirmed: the 9 events, the exec form (`command` + `args`, no shell, no `$VAR` expansion;
only `${CLAUDE_PROJECT_DIR}` and similar are substituted), `async`, the `SessionStart`
matchers and the `Notification` types used.

Corrections:

| Original design | Reality | Impact |
| --- | --- | --- |
| `StopFailure.error_type` | The field is `error`; also `error_details` and `last_assistant_message` (error text) | Reporter |
| `background_tasks` (count) | Array of objects (`id`, `type`, `status`, `description`, …) | Its length is stored |
| `PostToolBatch.tool_calls` (count) | Array with `tool_name`, `tool_input`, `tool_response` | Used only as a signal |
| `model` common | Only in `SessionStart`, and may be missing (missing on `resume`) | The last known value is kept |
| `timeout` bounds the hook | Doesn't apply to `async` hooks | Informational |
| `SessionEnd` without restrictions | Default budget of 1.5 s | Risk: see below |
| `Stop` at every end of turn | Doesn't run if the user interrupts | Consistent with rule 6 of §3.3 |
| — | `UserPromptSubmit` also fires for scheduled tasks and messages between sessions | No change: it still means `working` |

The risk of `SessionEnd`'s 1.5 s budget was resolved in S8: an `async` hook dies when
Claude closes; synchronous with `timeout: 5` writes completely (D8). If it is lost anyway,
the session becomes `ended` through the PID check (D15).

### S11 — Claude's PID

- The reporter's direct parent is `claude.exe` (no intermediate `cmd`) in every event.
- Claude Code exports **`CLAUDE_PID`** to the hook. The reporter can read it from the
  environment and get the start time with `(Get-Process -Id $env:CLAUDE_PID).StartTime`
  (+55 ms), without CIM. Fallback: the parent's `Win32_Process` (+185 ms at rest, up to
  4.8 s on a loaded machine).
- `powershell.exe -NoProfile` startup: ~240 ms at rest, but between 0.35 and 7.5 s were
  observed on a loaded machine. Since `updatedAt` uses the process creation time, the
  order stays correct; only the view's latency grows.
- Avoid `Add-Type` in the reporter: it compiles C# on every run (several seconds).

### S12 — Console windows

Every recorded process (≈70) reports `GetConsoleWindow() = 0`: Claude Code launches them
without a console, so no window can appear. Same in the terminal CLI (see "CLI in the
integrated terminal").

### S13 — `code` with a `.code-workspace`

Added with the project catalog. With a workspace open in one window,
`code "<file>.code-workspace"` from another focuses the existing window, without opening
another. `focusSession` prefers the workspace to the folder because a folder opened
*inside* a workspace is expected not to identify that window (not verified; it doesn't
change the design: the workspace is the exact target in any case).

### CLI in the integrated terminal

Session `c5b7b48d`, launched with the `claude.exe` bundled with the extension
(`CLAUDE_CODE_ENTRYPOINT=cli`, `TERM_PROGRAM=vscode`).

```
12:28:06  SessionStart       startup   model=claude-opus-5-5
12:28:37  UserPromptSubmit
12:28:42  PreToolUse/PostToolUse/PostToolBatch  Bash (×2, no permission: read-only commands)
12:28:55  PreToolUse         AskUserQuestion
12:28:55  PermissionRequest  AskUserQuestion
12:29:01  Notification       permission_prompt  "Claude needs your permission"
12:29:26  (transcript) question rejected: [Request interrupted by user for tool use]
          → no event; the session closed without SessionEnd (still asynchronous)
```

- Same sequence as the extension for `AskUserQuestion` (S9) and no consoles (S12).
- `SessionStart(startup)` in the CLI **does** bring `model`; in the extension it doesn't.
- The `permission_prompt` `message` in the CLI doesn't name the tool (*"Claude needs your
  permission"*): the tool name comes from `PermissionRequest`, not from the notification.
- Process chain: `claude.exe` ← `powershell.exe` (the terminal's shell) ← `Code.exe` (pty
  host, shared between windows). D18's `parentPid` fallback doesn't work in the terminal;
  there only `CLAUDE_MONITOR_WINDOW` attributes.
- `VSCODE_GIT_IPC_HANDLE` is in the terminal, `VSCODE_IPC_HOOK_CLI` isn't (matches S2).

## Closing

All spikes were resolved. Validated only in Phase 2, with the extension working: both
`CLAUDE_MONITOR_WINDOW` paths and the `parentPid` fallback (D18). In Phase 3: interruption
detection through the transcript.

**D18 validation in Phase 2 (2026-11-23).** With the extension installed in two windows,
new official-extension sessions carry a `host.windowId` equal to their window's (via the
extension host's `process.env`) and a `parentPid` equal to the `pid` that window publishes
in `state\windows\`: the main path and the fallback agree. The terminal path
(`environmentVariableCollection`) was also confirmed: a CLI session in the integrated
terminal (`c9b56922`, `TERM_PROGRAM=vscode`) carried `windowId` `943c4b5c…`, the hash of the
`Projects\projects-monitor` folder opened as a loose folder in that window (D21), while its
`parentPid` is the terminal's shell, as expected (in the terminal the PID fallback doesn't
work).

The spike hooks were removed when Phase 1 closed (`node scripts/spikes/install-spike-hooks.js
--remove`); they could be reinstalled without arguments to record raw events again.

---

# Phase 4 — S14 and S15

**Environment:** Windows 11 (10.0.26300), VS Code 1.147, Windows PowerShell 5.1.26100,
Node 24.19. Test of 2026-11-24, with the processes launched from Node with
`spawn(..., { windowsHide: true })` and the data on stdin, as the extension does.

## Tools

| File | Use |
| --- | --- |
| `scripts/spikes/s14-toast.ps1` | Shows a WinRT toast with the data it receives on stdin (`aumid`, `title`, `body`, `uri`, `sound`, `tag`, `group`) and checks that it landed in the Notification Center history |
| `scripts/spikes/s14-run.js` | Cases: `ps`, `vscode`, `sound`, `text`, `ext`. Measures end-to-end latency |
| `scripts/spikes/s15-sound.ps1` | Plays a `.wav` (path on stdin, accepts `%VAR%`) with `System.Media.SoundPlayer.PlaySync` |
| `scripts/spikes/s15-run.js` | Plays 8 candidates from `%WINDIR%\Media`, with a 2.5 s pause between them |

## Summary

| ID | Status | Result |
| --- | --- | --- |
| S14 | ✅ | The toast works through WinRT without modules, with VS Code's AppUserModelID (`Microsoft.VisualStudioCode`), without a console window. A click with `activationType="protocol"` focuses VS Code and reaches the URI. Latency from 1.1 to 2.3 s |
| S15 | ✅ | `SoundPlayer` from a hidden `powershell.exe` plays without a console. The sound starts 0.75 to 1.2 s after the `spawn`. Chosen default: `Windows Notify System Generic.wav` |

## Details

### S14 — Windows toast

- **Loading WinRT** in PowerShell 5.1 with
  `[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]`:
  240 to 410 ms. No module is needed (BurntToast is rejected).
- **AppUserModelID.** Both listed by `Get-StartApps` work: PowerShell's
  (`{1AC14E77-…}\WindowsPowerShell\v1.0\powershell.exe`) and VS Code's
  (`Microsoft.VisualStudioCode`). VS Code's is chosen: the toast shows VS Code's name and
  icon, which is what the user recognizes. If the user mutes VS Code in the Windows
  notification settings, these toasts are muted too (accepted).
- **Delivery:** in all 5 cases the toast landed in
  `ToastNotificationManager.History.GetHistory(aumid)` with its `Tag` and `Group`. That
  confirms Windows accepted it, but not that it was shown: in Do Not Disturb it stays in
  the history without popping up.
- `ToastNotifier.Setting` returned empty in the first two runs and `Enabled` in the
  following ones: it can't detect whether notifications are disabled.
- **Text:** the XML is built with `System.Xml` (escapes `<`, `&`, quotes) and passed to
  WinRT with `LoadXml`. The `text` case (accents, `ñ`, emoji, CJK, `<b>&amp;</b>`, quotes
  and `&&`) was delivered without errors. The data never goes through the command line.
- **Click:** with `activationType="protocol"` and `launch="vscode://file/<path>"`, the click
  focused VS Code and opened the file. With `vscode://local.claude-monitor/focus?session=…`
  (still without `registerUriHandler`) VS Code also receives the URI: only the handler is
  missing, and it is stable API.
- **Toast sound:** `<audio silent="true"/>` silences it. According to the documentation,
  in an unpackaged desktop app `audio src` only accepts `ms-winsoundevent:*`, not a custom
  `.wav` (not tested). That is why the toast is always silent and the priority sound plays
  through `SoundPlayer`, as in the in-app notification (change in D40 and §7.10).
- **Latency** end to end, from `spawn` to exit: 1.1 to 2.3 s. The first two runs, cold,
  exceeded the 2 s criterion. PowerShell startup dominates. Accepted: the toast goes out
  after a 3 s margin.
- **Tag and Group** would later allow removing the toast from the Notification Center when
  the block is resolved (`History.Remove(tag, group, aumid)`). Not part of Phase 4.

### S15 — Sound

- `New-Object Media.SoundPlayer <path>` + `Load()` + `PlaySync()`. With `Play()` the process
  ends right away and cuts the sound.
- **Latency:** `Load()` takes about 200 ms; the sound starts 0.75 to 1.2 s after the
  `spawn`, because of PowerShell startup. It is at the limit of the criterion (< 1 s);
  accepted for an alert.
- **Console:** no window appeared, in S14 or S15 (the user's observation).
- **Candidates** (in order): Notify System Generic, Notify Messaging, Notify Calendar,
  Notify Email, Message Nudge, Information Bar, Speech On and `ding`. The user chose
  **`Windows Notify System Generic.wav`** (~1.5 s). It exists on Windows 10 and 11.
- **Accepted consequence:** `SoundPlayer` doesn't respect Windows Do Not Disturb. A
  priority project plays its sound even if the toast is suppressed.

---

# Phase 5 — S16

**Environment:** Windows 11 (10.0.26300), VS Code 1.148.0, official Claude Code extension
loaded in the same window. Test of 2026-11-26 with a minimal extension in an *Extension
Development Host* window, about 110 min of logging.

## Tools

| File | Use |
| --- | --- |
| `scripts/spikes/s16-activity/` | Plain-JS test extension. Logs to `%USERPROFILE%\.claude\projects-monitor-spike\s16\events.jsonl` the changes of `window.state` (`focused`, `active`), editor and terminal events, and a sample of `window.state` every 1 s. Stores only types and times, no content. The `● S16` status bar button marks the start of each step. Loaded with `code --extensionDevelopmentPath=<folder> <project>` |
| `scripts/spikes/s16-report.js` | Timeline and `active` transitions, with the time since the last signal (`--clear` deletes the log) |

The `Ctrl+Alt+K` shortcut of the first attempt didn't reach VS Code when the focus was on
the terminal or the Claude panel. That is why it was replaced by the status bar button.

## Summary

| ID | Status | Result |
| --- | --- | --- |
| S16 | ✅ → D46 | `window.state.active` exists since `@types/vscode` 1.90 and works in 1.148. It becomes `false` about **45 s** after the last detected activity (43 to 55 s, also with the window focused) and returns to `true` with the first input. It counts workbench activity (editor, tabs, terminal, keys). Most likely the Claude panel, a webview, does **not** count. `focusIdleMinutes` stays at 10 |

## Details

- **Availability:** `'active' in window.state` is `true` in 1.148, and
  `onDidChangeWindowState` emits `active` changes just like `focused` ones. The 1 s sample
  never saw a change without an event: the event is enough.
- **Inactivity, with the window focused** (`still` step): `active` became `false` 44 s
  after the last click and stayed that way for 3.5 min, until the next input. Same in
  `panel prompt` (43 s after the last tab change) and in `terminal` (66 s after the mark,
  about 45 s after the last key in the terminal). The delay is fixed and decided by
  VS Code: it can't be configured.
- **Without focus** (another window, browser, `Win+L`): `focused` becomes `false` instantly
  and `active`, 45 to 69 s later.
- **On returning:** with focus regained, `active` can stay `false` until the first input
  (5 s in one case), and then becomes `true` instantly. Focus alone doesn't prove you are
  present.
- **Screen lock** (`Win+L`): the window loses focus. For the focus clock it is equivalent
  to switching applications.
- **Claude panel:** `focused` stays `true` while you use the panel. In `panel prompt`
  (typing in the panel after opening its tab) `active` dropped ~45 s after the last tab
  change and didn't come back for 17 min. In `panel scroll` there were no changes either
  while scrolling. The two times `active` went back to `true` in those steps, the window
  lost focus 0.1 and 1.6 s later: probably the `Alt` of `Alt+Tab`, not the step's action.
  Probable conclusion (not isolated in a dedicated test): events inside a webview don't
  reach the workbench's activity detector, because they live in another document.
- **Terminal:** there is no "typing" event. `onDidChangeTerminalState` fires only once
  (`isInteractedWith`) and the shell integration APIs only report executed commands. But
  keys in the terminal do keep `active`: it is part of the workbench DOM.
- **Editor events** (`selection`, `visibleRanges`, document changes): they come from the
  same user input that already moves `active`. They add no new signal.

**Consequences for the design** (D46, §10.4):
1. The main activity signal is `window.state.active`. While it is `true` there is
   presence. When it becomes `false`, the last activity was about 45 s earlier.
2. The Claude panel generates no activity. To compensate, the hook events of the window's
   sessions count (`UserPromptSubmit`, exit from `needs_*`), and the spans in which Claude
   works already add up through the union (D42).
3. `focusIdleMinutes` is measured from the last activity. With 10 min, reading a long
   answer in the panel (scrolling, which isn't detected) still counts. With less, that
   reading time would be cut.
4. Editor events aren't used.

---

# Usage adjustment 5 — S17

**Environment:** Windows 11 (10.0.26300), VS Code 1.148.0. Manual test of 2026-11-28 with
a minimal extension in an *Extension Development Host* window.

## Tools

| File | Use |
| --- | --- |
| `scripts/spikes/s17-notification/` | Plain-JS test extension. The `● S17` status bar button opens the list of variants: native alert (info and warning, with **Go** / **Snooze** buttons) and `withProgress` alerts in `Notification` (`command:` links in the message or the title, with and without `increment: 100`, with *Cancel*, and one that closes by itself after 10 s). The links show the command and argument received in the status bar. Loaded with `code --new-window --extensionDevelopmentPath=<absolute folder path>`: with a relative path, VS Code doesn't find the extension |

## Summary

| ID | Status | Result |
| --- | --- | --- |
| S17 | ✅ → usage adjustment 5 | A `withProgress` alert can be closed from code by resolving its promise, and doesn't stay in the notification center. `command:` links with arguments work, in both the message and the title. With `increment: 100` the progress bar isn't visible. Without `cancellable` it has no buttons: it stays on screen until the extension closes it. It is more compact than the native alert with buttons. Whether the native alert's timeout pauses without focus wasn't measured (not needed: the new alert closes by state) |

## Details

- **Links:** `[Go](command:<id>?<encoded JSON>)` runs the command with the argument, in the
  title and in the message. The command doesn't need to be listed in `contributes`.
- **Bar:** without `increment` the animated bar appears; with `report({ increment: 100 })`
  from the start, it isn't visible.
- **Persistence:** the progress alert doesn't hide by itself. With `cancellable: true` the
  *Cancel* button appears, which can dismiss it but takes one more row and loses the
  compactness.
- **Closing:** after resolving the promise with the window unfocused, on returning the
  alert was gone, both from the screen and from the notification center.
- **What is lost:** the custom buttons and the warning icon for `error`s.

---

# Usage adjustment 6 — S18

**Environment:** Windows 11 (10.0.26300), VS Code 1.148.0. Manual test of 2026-11-28 with
a minimal extension in an *Extension Development Host* window.

## Tools

| File | Use |
| --- | --- |
| `scripts/spikes/s18-clipboard-image/` | Plain-JS test extension. The `● S18` status bar button opens a webview with the report's CSP plus `img-src blob:`, which draws a sample SVG (light palette, accents and `ñ`) on a ×2 canvas and tries three variants: **A** `clipboard.write` with `ClipboardItem({ 'image/png': Promise<Blob> })` inside the click, **B** await the `Blob` and then call `clipboard.write`, and **C** send the PNG in base64 to the extension and save it with the dialog. Log in the webview and in the "S18" output channel. Loaded with `code --new-window --extensionDevelopmentPath=<absolute folder path>` |

## Summary

| ID | Status | Result |
| --- | --- | --- |
| S18 | ✅ → D55 | The webview can write a PNG to the clipboard: `navigator.clipboard` and `ClipboardItem` exist, `ClipboardItem.supports('image/png')` is `true`, the context is secure (`vscode-webview://…`) and the `clipboard-write` permission is `granted`. All three variants work, B too: waiting a second doesn't lose the click's permission. The SVG loaded as `blob:` with `img-src blob:` is drawn without tainting the canvas. The image pastes well |

## Details

- **PNG:** 1600×820 (800×410 at ×2 scale), about 77 KB. Generating it takes ~1 s, always
  the same: the button is disabled meanwhile.
- **Chosen variant:** A (the promise inside the `ClipboardItem`), in case a future version
  gets stricter about activation. C (save through the extension) remains plan B,
  unimplemented.
