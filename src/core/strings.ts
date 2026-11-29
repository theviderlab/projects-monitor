// All UI texts, in English (D6).
//
// Every text goes through `t()`, which the extension wires to `vscode.l10n.t` on activation
// (`setTranslator`): with an `l10n/bundle.l10n.<language>.json` bundle it gets translated without
// touching this module. The keys are the English text with `{0}`, `{1}` as in `vscode.l10n`.
// The texts are getters so they are evaluated after the translator is wired. This module
// does not import `vscode`: without a translator, `t()` only replaces the `{n}` (unit tests).

import type { SelfTestFailure } from './selfTest';
import { DisplayState } from './types';

export type Translator = (message: string, ...args: Array<string | number>) => string;

export const formatMessage: Translator = (message, ...args) =>
  message.replace(/\{(\d+)\}/g, (m, i: string) => (args[Number(i)] !== undefined ? String(args[Number(i)]) : m));

let translate: Translator = formatMessage;

export function setTranslator(fn: Translator): void {
  translate = fn;
}

export function t(message: string, ...args: Array<string | number>): string {
  return translate(message, ...args);
}

export const STATE_LABEL: Readonly<Record<DisplayState, string>> = {
  get needs_permission() { return t('Needs permission'); },
  get needs_answer() { return t('Needs answer'); },
  get error() { return t('Error'); },
  get stale() { return t('Stale'); },
  get working() { return t('Working'); },
  get idle() { return t('Idle'); },
  get ended() { return t('Ended'); },
};

export const S = {
  get viewTitle() { return t('Projects Monitor'); },
  get unknownProject() { return t('Unknown project'); },
  untitledSession: (shortId: string) => t('Session {0}', shortId),
  background: (n: number) => t('{0} background', n),
  needsYou: (n: number) => t('{0} needs you', n),
  working: (n: number) => t('{0} working', n),
  idle: (n: number) => t('{0} idle', n),
  problem: (n: number) => t('{0} error', n),
  ended: (n: number) => t('{0} ended', n),
  get now() { return t('now'); },
  minutes: (n: number) => t('{0}m', n),
  hours: (n: number) => t('{0}h', n),
  days: (n: number) => t('{0}d', n),
  get compacting() { return t('Compacting conversation'); },
  get derivedProcessGone() { return t('Claude process is no longer running'); },
  get derivedIdleTimeout() { return t('No activity for 24 hours'); },
  get derivedInterrupted() { return t('Interrupted by the user (seen in the transcript)'); },
  get probablyAnswered() { return t('Probably answered'); },
  derivedAnswered: (state: string) =>
    t('Was waiting ({0}) when you left its window; no event has confirmed the answer yet', state),
  derivedStale: (state: string) => t('No events for a while (last state: {0})', state),
  get statusBarNone() { return t('No active Claude sessions'); },
  get statusBarTooltipHeader() { return t('Projects Monitor — click to open'); },
  get tooltipProject() { return t('Project'); },
  get tooltipPath() { return t('Path'); },
  get tooltipModel() { return t('Model'); },
  get tooltipMessage() { return t('Message'); },
  get tooltipLastReply() { return t('Last reply'); },
  get tooltipUpdated() { return t('Updated'); },
  get tooltipWindow() { return t('Window'); },
  get tooltipCwd() { return t('Working directory'); },
  get thisWindow() { return t('this window'); },
  get go() { return t('Go'); },
  get snooze() { return t('Snooze'); },
  get dismiss() { return t('Dismiss'); },
  get snoozed() { return t('snoozed'); },
  snoozedFor: (project: string, minutes: number) => t('{0}: notifications snoozed for {1} minutes.', project, minutes),
  snoozedUntil: (time: string) => t('Snoozed until {0}', time),
  get inThisWindow() { return t('This session is in the current window.'); },
  get noTarget() { return t("Can't tell which folder this session belongs to."); },
  targetMissing: (p: string) => t('The folder no longer exists: {0}', p),
  focusFailed: (p: string) =>
    t("Couldn't switch to the window for {0}. Open it here instead? This replaces the current workspace.", p),
  get openHere() { return t('Open here'); },
  get pickTitle() { return t('Claude sessions'); },
  get pickPlaceholder() { return t('Jump to a session (most urgent first)'); },
  installConfirm: (settings: string) =>
    t('Add the Projects Monitor hooks to {0}? Existing hooks are kept and a backup is saved first.', settings),
  get install() { return t('Install'); },
  installDetail: (events: number, settings: string, reporter: string, dataDir: string) =>
    [
      t('This will:'),
      t('• Add hooks for {0} Claude Code events (session start, prompt, permission request, stop…) to {1}. Each one runs powershell.exe -ExecutionPolicy Bypass on the reporter script. Your other hooks are kept, and a backup is saved first.', events, settings),
      t('• Copy the reporter script to {0}.', reporter),
      t('• Keep session state and time tracking in {0}. Your prompts are never stored, and nothing is sent over the network.', dataDir),
      '',
      t('Undo it any time with Uninstall Hooks. Uninstalling the extension also removes the hooks.'),
    ].join('\n'),
  get setupOffer() {
    return t('Projects Monitor needs to add hooks to Claude Code to see your sessions. Nothing is changed until you confirm.');
  },
  get installHooksEllipsis() { return t('Install Hooks…'); },
  get claudeCodeDetected() {
    return t('Claude Code is installed. Next, install the Projects Monitor hooks so its sessions show up.');
  },
  get showWalkthrough() { return t('Show Walkthrough'); },
  uninstallConfirm: (settings: string) =>
    t('Remove the Projects Monitor hooks from {0}? Other hooks are kept and a backup is saved first.', settings),
  get uninstall() { return t('Uninstall'); },
  installed: (backup: string | null) =>
    backup
      ? t('Projects Monitor hooks installed. Claude Code sessions that are already open pick them up after a restart; check with /hooks. Backup: {0}', backup)
      : t('Projects Monitor hooks installed. Claude Code sessions that are already open pick them up after a restart; check with /hooks.'),
  get alreadyInstalled() { return t('Projects Monitor hooks are already installed and up to date.'); },
  uninstalled: (backup: string | null) =>
    backup ? t('Projects Monitor hooks removed. Backup: {0}', backup) : t('Projects Monitor hooks removed.'),
  get notInstalled() { return t('Projects Monitor hooks were not installed.'); },
  installFailed: (msg: string) => t("Couldn't update the Claude Code settings: {0}", msg),
  hooksOutdated: (settings: string) =>
    t('The Projects Monitor hooks in {0} are from an older version. Update them?', settings),
  get updateHooks() { return t('Update Hooks'); },
  hooksMissing: (settings: string) =>
    t("The Projects Monitor hooks are missing from {0}, so sessions won't show up. Reinstall them?", settings),
  get reinstallHooks() { return t('Reinstall Hooks'); },
  get dontAskAgain() { return t("Don't Ask Again"); },
  get checkSetup() { return t('Check Setup'); },
  get checkingSetup() { return t('Projects Monitor: checking setup…'); },
  get setupOutputName() { return t('Projects Monitor'); },
  setupReportTitle: (when: string) => t('Projects Monitor — Check Setup ({0})', when),
  setupSettingsLine: (file: string) => t('Claude Code settings: {0}', file),
  setupDataLine: (dir: string) => t('Data folder: {0}', dir),
  setupClaudeExtension: (version: string) => t('Claude Code found (VS Code extension {0}).', version),
  setupClaudeFound: (file: string) => t('Claude Code found ({0}).', file),
  get setupClaudeMissing() {
    return t("Claude Code not found: neither the Claude Code extension nor its files (~/.claude.json, ~/.claude/projects) are there. Sessions show up once Claude Code is installed and has run once.");
  },
  setupSettingsUnreadable: (file: string, err: string) =>
    t("Couldn't read {0}: {1}. Fix the file and run Install Hooks again.", file, err),
  setupDisableAllHooks: (file: string) =>
    t('"disableAllHooks" is true in {0}: Claude Code runs no hooks, so sessions won\'t show up.', file),
  get setupHooksCurrent() { return t('Hooks installed and up to date.'); },
  get setupHooksOutdated() { return t('Hooks are from an older version: run Install or Update Hooks.'); },
  get setupHooksMissing() { return t('Hooks not installed: run Install Hooks.'); },
  setupReporterMissing: (file: string) => t('The hooks run {0}, but the file is missing: run Install Hooks.', file),
  get setupReporterDiffers() {
    return t("The installed reporter isn't the one this version ships; it's updated on the next activation, or run Install Hooks.");
  },
  setupReporterCurrent: (file: string) => t('Reporter installed and up to date ({0}).', file),
  get setupPowerShellUnavailable() { return t("Couldn't run powershell.exe, which the hooks need."); },
  setupPolicyBlocked: (policy: string, scope: string) =>
    t("Execution Policy {0} is set by Group Policy ({1}); -ExecutionPolicy Bypass can't override it, so the reporter is blocked. Ask your administrator.", policy, scope),
  setupLanguageMode: (mode: string) =>
    t('PowerShell runs in {0} (AppLocker or WDAC); the reporter needs FullLanguage.', mode),
  setupPowerShellOk: (version: string, gpo: string | null) =>
    gpo
      ? t('PowerShell {0}: the Execution Policy allows the reporter (Group Policy: {1}).', version, gpo)
      : t('PowerShell {0}: the Execution Policy allows the reporter.', version),
  get setupSelfTestSkipped() { return t('Reporter test skipped: the reporter is not installed.'); },
  setupSelfTestOk: (ms: number) => t('Reporter test passed ({0} ms).', ms),
  setupSelfTestFailed: (reason: string, detail: string) =>
    detail ? t('Reporter test failed: {0}. Details: {1}', reason, detail) : t('Reporter test failed: {0}.', reason),
  get setupNoEvents() {
    return t('No session events yet. Start a Claude Code session; sessions that were already open pick up the hooks after a restart.');
  },
  setupLastEvent: (ago: string) => t('Last session event: {0} ago.', ago),
  get setupLastEventNow() { return t('Last session event: less than a minute ago.'); },
  setupProblems: (n: number) => (n === 1 ? t('1 problem found.') : t('{0} problems found.', n)),
  get setupAllGood() { return t('Everything looks right.'); },
  selfTestReason: (reason: SelfTestFailure, seconds: number) => {
    switch (reason) {
      case 'no-powershell': return t("powershell.exe couldn't be started");
      case 'execution-policy': return t('PowerShell refused the script because of the Execution Policy');
      case 'antivirus': return t('the antivirus blocked the script');
      case 'timeout': return t("the reporter didn't finish within {0} s", seconds);
      case 'reporter-error': return t('the reporter logged an error');
      case 'exit-code': return t('PowerShell exited with an error');
      default: return t("the reporter didn't write the session");
    }
  },
  selfTestFailed: (reason: SelfTestFailure, detail: string, seconds: number) => {
    const d = detail || t('no details');
    switch (reason) {
      case 'no-powershell':
        return t("The hooks are installed, but powershell.exe couldn't be started, so sessions won't show up ({0}).", d);
      case 'execution-policy':
        return t("The hooks are installed, but PowerShell refused to run the reporter because of an Execution Policy set by Group Policy, so sessions won't show up. Ask your administrator to allow it. Details: {0}", d);
      case 'antivirus':
        return t("The hooks are installed, but your antivirus blocked the reporter script, so sessions won't show up. Details: {0}", d);
      case 'timeout':
        return t("The hooks are installed, but the reporter didn't finish within {0} s; sessions may not show up. Details: {1}", seconds, d);
      default:
        return t('The hooks are installed, but the reporter test failed, so sessions may not show up. Details: {0}', d);
    }
  },
  settingsMigrated: (count: number) =>
    t('Projects Monitor copied {0} setting(s) from the old Claude Monitor names (claudeMonitor.*).', count),
  sessionsDirError: (msg: string) => t("Projects Monitor can't watch the sessions folder ({0}); falling back to polling.", msg),
  get otherGroup() { return t('Other'); },
  get otherTooltip() { return t('Sessions in folders that are not part of any workspace in the catalog'); },
  get workspaceFile() { return t('Workspace'); },
  get folders() { return t('Folders'); },
  get noFolders() { return t('(none)'); },
  unreadableWorkspace: (msg: string) => t("Couldn't read this workspace file: {0}", msg),
  get remote() { return t('Remote'); },
  get remoteNoSessions() { return t('Opens in a remote window. Sessions running there are not monitored.'); },
  get openInWindow() { return t('Open in some window'); },
  workspacesFolderMissing: (p: string) => t("Projects Monitor: the workspaces folder doesn't exist: {0}", p),
  workspacesFolderEmpty: (p: string) => t('Projects Monitor: no .code-workspace files in {0}', p),
  get chooseFolder() { return t('Choose Folder'); },
  get chooseFolderTitle() { return t('Folder with your .code-workspace files'); },
  get noWorkspacesFolder() { return t('No workspaces folder configured. Choose one?'); },
  get noProjects() { return t('No projects in the catalog.'); },
  get projectPickTitle() { return t('Projects Monitor projects'); },
  get projectPickPlaceholder() { return t('Open or switch to a project'); },
  workspaceMissing: (p: string) => t('The workspace file no longer exists: {0}', p),
  get noEndedSessions() { return t('No ended sessions to clear.'); },
  clearedEnded: (n: number) => (n === 1 ? t('Cleared 1 ended session.') : t('Cleared {0} ended sessions.', n)),
  get sessionGone() { return t('That Claude session is no longer in the list.'); },
  get finished() { return t('Finished'); },
  get priorityProject() { return t('Priority project: notifies when Claude finishes, and notifications play a sound'); },
  priorityOn: (name: string) =>
    t('{0} is now a priority project: you are notified when Claude finishes, and its notifications play a sound.', name),
  priorityOff: (name: string) => t('{0} is no longer a priority project.', name),
  get dismissFailed() { return t('The session changed while removing it; it was kept.'); },

  // Manual time (D47).
  get timerStatusName() { return t('Projects Monitor timer'); },
  timerTooltip: (project: string) => t('Timer running: {0}', project),
  get timerStarted() { return t('Started'); },
  get timerNote() { return t('Note'); },
  get clickToStop() { return t('Click to stop'); },
  timerRunningSince: (time: string) => t('Timer running since {0}', time),
  get startTimerTitle() { return t('Start timer'); },
  get pickTimeProject() { return t('Choose a project'); },
  timerAlreadyRunning: (project: string) => t('The timer is already running for {0}.', project),
  get noTimerRunning() { return t('No timer is running.'); },
  noTimerRunningFor: (project: string) => t('No timer is running for {0}.', project),
  timerAlreadyStopped: (project: string) => t('The timer for {0} was already stopped in another window.', project),
  timersRunning: (n: number) => t('{0} timers', n),
  get clickToChooseStop() { return t('Click to choose which one to stop'); },
  get stopTimerTitle() { return t('Stop timer'); },
  get pickTimerToStop() { return t('Choose the timer to stop'); },
  timerStopped: (project: string, duration: string) => t('Timer stopped: {0}, {1}.', project, duration),
  timerDiscarded: (project: string) => t('Timer for {0} discarded: it ran for less than a minute.', project),
  stopTitle: (project: string, start: string) => t('Stop the timer for {0} (started {1})', project, start),
  get stopPlaceholder() { return t('The timer has been running for a long time. Was it forgotten?'); },
  stopNow: (duration: string) => t('Stop now ({0})', duration),
  get stopAt() { return t('Stop at…'); },
  get stopAtHint() { return t('Choose when you actually stopped'); },
  get addEntryTitle() { return t('Add time entry'); },
  addEntryFor: (project: string) => t('Add time entry: {0}', project),
  get startPrompt() { return t('Start time (local)'); },
  endPrompt: (start: string) => t('End time (local). Started {0}; HH:mm means that day, or the next if earlier.', start),
  get notePrompt() { return t('Note (optional). Press Enter to skip.'); },
  get notePlaceholder() { return t('For example: Client call'); },
  get timeFormatHint() { return t('YYYY-MM-DD HH:mm, or HH:mm'); },
  get invalidTime() { return t('Use YYYY-MM-DD HH:mm, or HH:mm.'); },
  get timeInFuture() { return t('That time is in the future.'); },
  get endBeforeStart() { return t('The end must be after the start.'); },
  longEntryWarning: (resolved: string, duration: string) =>
    t('{0} · {1}: longer than 12 hours. Press Enter if that is right.', resolved, duration),
  entryAdded: (project: string, duration: string) => t('Time entry added: {0}, {1}.', project, duration),
  get editEntriesTitle() { return t('Edit time entries'); },
  editEntriesFor: (project: string) => t('Time entries: {0}', project),
  get pickEntry() { return t('Choose an entry (most recent first)'); },
  get noManualEntries() { return t('There are no manual time entries yet.'); },
  noManualEntriesFor: (project: string) => t('{0} has no manual time entries.', project),
  get editStart() { return t('Edit start'); },
  get editEnd() { return t('Edit end'); },
  get editNote() { return t('Edit note'); },
  get changeProject() { return t('Change project'); },
  get deleteEntry() { return t('Delete'); },
  deleteEntryConfirm: (project: string, entry: string) => t('Delete this time entry of {0}? {1}', project, entry),
  get entryGone() { return t('That time entry no longer exists (it was changed in another window).'); },
  get entryChanged() { return t('That time entry changed in another window; nothing was saved. Try again.'); },
  get manualBusy() { return t('The manual time file is busy (another window is saving it). Try again.'); },
  manualUnreadable: (file: string) => t("Can't read the manual time file, so it won't be changed: {0}", file),
  manualNewerVersion: (file: string) =>
    t('The manual time file was written by a newer version of Projects Monitor, so it won\'t be changed: {0}', file),
  manualWriteFailed: (msg: string) => t("Couldn't save the manual time: {0}", msg),
  get openFile() { return t('Open File'); },
  windowsMapUnreadable: (file: string) =>
    t("Can't read the window map used to attribute time to projects, so it won't be changed until it is fixed or deleted: {0}", file),
  windowsMapNewerVersion: (file: string) =>
    t("The window map used to attribute time was written by a newer version of Projects Monitor, so it won't be changed: {0}", file),

  // Time report (D48).
  get reportTitle() { return t('Time Report'); },
  get reportProject() { return t('Project'); },
  get reportFrom() { return t('From'); },
  get reportTo() { return t('To'); },
  get reportRefresh() { return t('Refresh'); },
  get exportCsv() { return t('Export CSV'); },
  get markReported() { return t('Mark as Reported'); },
  get copyImage() { return t('Copy as Image'); },
  get imageCopied() { return t('Report copied to the clipboard as an image.'); },
  imageCopyFailed: (msg: string) => t("Couldn't copy the report as an image: {0}", msg),
  get showBreakdown() { return t('Show Claude / focus / manual'); },
  get totalHours() { return t('Total hours'); },
  reportRange: (from: string, to: string) => t('{0} to {1}', from, to),
  lastReported: (day: string) => t('Last reported through {0}', day),
  get neverReported() { return t('Not reported yet'); },
  get invalidRange() { return t('From must be on or before To.'); },
  get noTimeInRange() { return t('No time recorded in this range.'); },
  get chartDays() { return t('Hours per day'); },
  get chartWeeks() { return t('Hours per week (Monday to Sunday)'); },
  get colDate() { return t('Date'); },
  get colHours() { return t('Hours'); },
  get colClaude() { return t('Claude'); },
  get colFocus() { return t('Focus'); },
  get colManual() { return t('Manual'); },
  get colTotal() { return t('Total'); },
  get breakdownNote() { return t('Claude, focus and manual time overlap, so together they can add up to more than the total.'); },
  barTooltip: (when: string, hours: string, claude: string, focus: string, manual: string) =>
    t('{0}: {1} h (Claude {2} · Focus {3} · Manual {4})', when, hours, claude, focus, manual),
  unreadableTimeFiles: (n: number) =>
    n === 1 ? t("1 time file couldn't be read and was skipped.") : t("{0} time files couldn't be read and were skipped.", n),
  reportPanelTitle: (project: string) => t('Time: {0}', project),
  get noTimeData() { return t('There is no recorded time yet and no projects in the catalog.'); },
  get csvFilter() { return t('CSV files'); },
  csvExported: (file: string, project: string, next: string) =>
    t('Exported {0}. The next report for {1} starts on {2}.', file, project, next),
  csvWriteFailed: (msg: string) => t("Couldn't save the CSV file: {0}", msg),
  csvSavedNotMarked: (file: string) =>
    t('Exported {0}, but the report date was not saved, so the next report will start on the same day.', file),
  markedReported: (project: string, day: string, next: string) =>
    t('{0} marked as reported through {1}. The next report starts on {2}.', project, day, next),
  reportsWriteFailed: (msg: string) => t("Couldn't save the report date: {0}", msg),
  get reportsBusy() { return t('The reports file is busy (another window is saving it). Try again.'); },
  reportsUnreadable: (file: string) => t("Can't read the reports file, so it won't be changed: {0}", file),
  reportsNewerVersion: (file: string) =>
    t("The reports file was written by a newer version of Projects Monitor, so it won't be changed: {0}", file),
};
