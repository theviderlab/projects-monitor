# Changelog

All notable changes to Projects Monitor are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-11-29

First public release.

### Added

- Session states for every local Claude Code session, across all VS Code windows:
  **Working**, **Needs permission**, **Needs answer**, **Idle**, **Error** and **Ended**,
  plus **stale** for sessions without events for a long time and **probably answered**
  for permissions approved without a signal from Claude Code.
- Project tree in its own activity bar view: a catalog of the `.code-workspace` files in
  `projectsMonitor.workspacesFolder` (including remote workspaces), an **Other** group,
  open or jump to a project's window, and session details in tooltips.
- Status bar with the counts per state, and a quick pick sorted by urgency
  (`Ctrl+Alt+M`).
- Notifications when a session needs you, shown once in the focused window, with **Go**,
  **Snooze** and **Dismiss**; a Windows notification when no VS Code window is focused;
  priority projects with sound and end-of-turn alerts.
- Time tracking per project from three sources (Claude, window focus and manual timers or
  entries), with a time report per date range, CSV export and **Copy as Image**.
- Hook setup: **Install or Update Hooks** with a confirmation that lists every change,
  **Uninstall Hooks**, a reporter self-test after installing, **Check Setup** diagnostics
  and a **Get Started** walkthrough. Uninstalling the extension removes the hooks.

[Unreleased]: https://github.com/theviderlab/projects-monitor/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/theviderlab/projects-monitor/releases/tag/v0.1.0
