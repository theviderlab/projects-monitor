# CLAUDE.md

VS Code extension (Windows), **Projects Monitor** (`theviderlab.projects-monitor`, D56,
D58), that monitors several Claude Code sessions in parallel.
Claude Code hooks → `scripts/reporter.ps1` → one JSON per session in
`%USERPROFILE%\.claude\projects-monitor\sessions\` → the extension shows it (tree, status
bar, notifications, toasts) and tracks time per project.

- What it does, for users: [README.md](README.md)
- Current design (signals, state machine, contracts, extension, time tracking):
  [docs/architecture.md](docs/architecture.md)
- Decisions D1…D69: [docs/decisions.md](docs/decisions.md)
- Pending Phase 6 steps (publishing): [docs/roadmap.md](docs/roadmap.md)
- Commands, layout and conventions, in full: [CONTRIBUTING.md](CONTRIBUTING.md)
- Spike results (archived): [docs/archive/spikes.md](docs/archive/spikes.md)

Before changing behavior, look up the related decision in `docs/decisions.md`. If the
change contradicts a decision, revise its row (with the date); if it adds one, append a
row with the next number. Update the affected section of `docs/architecture.md` (and the
README, if users see the change) in the same change.

## Commands

Use `make` (GNU make, already installed). `make help` lists every target; the full table
is in CONTRIBUTING.md.

| To | Command |
| --- | --- |
| Compile | `make build` |
| Type-check (fast) | `make typecheck` |
| Unit tests (~2 s) | `make test-unit` |
| Reporter tests (~2–3 min) | `make test-reporter` (filter: `make test-reporter FILTER="text"`) |
| Everything, before calling something done | `make check` (types + unit + reporter) |
| Package the `.vsix` files | `make package` |
| Reporter log | `make logs` (`LINES=200`); requires `PROJECTS_MONITOR_DEBUG=1` |
| Time tracking diagnostics | `make time-check` (`SINCE=2h\|HH:mm\|date`, `PROJECT=`, `FROM=`, `TO=`, `CSV=`); only reads `time\` |

From a Claude session:

- **Don't run** `make watch` or `make logs-follow`: they block indefinitely.
- If you only touched `src/`, `make typecheck` + `make test-unit` are enough while
  iterating; if you touched `scripts/reporter.ps1`, run `make test-reporter`. At the end,
  `make check`.
- `make clean-test` and `make demo` open a VS Code window: run them only if the user asks.
- `make install`, `make uninstall`, `make release` and `make dev-hooks` change the user's
  environment (installed VS Code extension, version, commit and tag, hooks): run them
  only if the user asks (`make release DRY=1` only previews).
- User-visible changes get a line under `## [Unreleased]` in `CHANGELOG.md` (D65).

## Layout

- `src/core/`: pure logic, **without importing `vscode`** (D26), testable with
  `node:test`. UI texts go in `core/strings.ts` with the injectable translator (D36).
- `src/*.ts`: integration with the VS Code API (tree, status bar, notifications, window
  registry, commands).
- `scripts/reporter.ps1`: the reporter the hooks run. `scripts/test-reporter.ps1`: its
  tests.
- `scripts/time-check.js`, `scripts/install-dev-hooks.js`, `scripts/clean-test.js`,
  `scripts/demo-scenario.js`, `scripts/release.js`: development tools (`make time-check`,
  `make dev-hooks`, `make clean-test`, `make demo`, `make release`); not packaged.
  `scripts/check-package.ps1`: the `.vsix` allowlist that CI and the release workflow run.
- `test/unit/*.test.ts`: unit tests (compiled to `out/test/unit/`).
- `test/fixtures/`: sample hook events and session files.

## Conventions

- **Language:** everything in English (D59): UI, states, JSON keys, commits, comments and
  documentation.
- **No runtime dependencies** (`dependencies` empty). Only the devDependencies listed in
  CONTRIBUTING.md. No Pester, mocha or bundlers.
- **No network:** no telemetry, no HTTP.
- **Reporter (PowerShell 5.1):** never writes to stdout, always exits with 0, writes with
  tmp + `File.Replace` inside the per-session lock, UTF-8 without BOM, no `Add-Type`. Read
  `docs/architecture.md` §3.3, §4 and §5 before touching it.
- **Never** store the text of the user's prompts, not in the state nor in the log.
- New unit tests for new logic in `src/core/`; new cases in `test-reporter.ps1` for
  reporter changes.
- New settings: add them to `package.json` (`contributes.configuration`) with their text
  in `package.nls.json`, and to the README's settings table.
- Code comments cite `Dnn`, `spike Snn` and `architecture.md N.M`.
