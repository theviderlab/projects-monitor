# What installing the hooks does

Claude Code runs *hooks*, small commands, when something happens in a session: it
starts, you send a prompt, it asks for permission, it stops. Projects Monitor adds one
hook for each of those events.

**What changes on your machine**

- `~/.claude/settings.json` gets the Projects Monitor hooks. Hooks you already have are
  kept, and a backup (`settings.json.bak-<date>`) is saved before writing.
- The reporter script is copied to `~/.claude/projects-monitor/reporter.ps1`. Each hook
  runs it with `powershell.exe -ExecutionPolicy Bypass`.
- Session state and time tracking are kept in `~/.claude/projects-monitor/`.

**What never happens**

- Your prompts are never stored.
- Nothing is sent over the network: there is no telemetry.

**Undo**

Run **Projects Monitor: Uninstall Hooks**. Uninstalling the extension also removes the
hooks.

Claude Code sessions that are already open pick up the hooks after a restart.
