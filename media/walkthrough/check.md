# Check Setup

**Projects Monitor: Check Setup** writes a report to the Output panel. It checks:

- that Claude Code is installed;
- that `~/.claude/settings.json` can be read, has the hooks, and does not turn all hooks
  off (`disableAllHooks`);
- that the reporter script is installed and up to date;
- that PowerShell may run it: an Execution Policy set by Group Policy, or a restricted
  language mode, can block it;
- that the reporter actually works, by running it once on a test event;
- when the last session event arrived.

Each problem comes with what to do about it. The report shows `~` instead of your user
folder, so you can paste it into a bug report.
