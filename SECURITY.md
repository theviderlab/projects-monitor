# Security policy

Projects Monitor changes Claude Code's configuration and runs a PowerShell script on every
hook event, with your user's permissions. Security reports are taken seriously.

## Supported versions

Only the latest published version gets security fixes. Update the extension before
reporting, if you can.

## Reporting a vulnerability

**Don't open a public issue.** Report it privately through GitHub:
[**Report a vulnerability**](https://github.com/theviderlab/projects-monitor/security/advisories/new)
(the *Security* tab of this repository).

Include the extension version, what an attacker can do and the steps to reproduce it. If
you attach a debug log or a Check Setup report, replace your user folder with `~`.

This is a project maintained by one person in their spare time: reports are handled on a
best-effort basis. You will get an answer in the advisory, and the fix is published as a
new version with a `Security` entry in [CHANGELOG.md](CHANGELOG.md). Credit is given in the
advisory unless you prefer otherwise.

## Scope

In scope, for example:

- The reporter (`scripts/reporter.ps1`, copied to
  `%USERPROFILE%\.claude\projects-monitor\reporter.ps1`): anything that makes it execute
  content from its input, write outside its data folder or store prompt text.
- The hooks it adds to `~/.claude/settings.json` (`powershell.exe -ExecutionPolicy
  Bypass`) and how it installs, updates and removes them.
- The extension's URI handler (used by the Windows toasts) and the time report webview.
- Anything that sends data off the machine: the extension makes no network calls.

Out of scope: vulnerabilities in Claude Code, VS Code or PowerShell themselves (report
them to their vendors), and attacks that already require running code as your user.
