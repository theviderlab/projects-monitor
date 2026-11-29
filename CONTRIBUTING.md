# Contributing to Projects Monitor

Thanks for your interest. This guide covers how to build, test and change the extension.
For how it works, read [docs/architecture.md](docs/architecture.md); for why it works
that way, [docs/decisions.md](docs/decisions.md).

## Prerequisites

- Windows 10 or 11 (the extension and its reporter are Windows-only).
- Node.js 24 and npm.
- GNU make (the `Makefile` is the entry point for every task).
- VS Code 1.90 or later, and Claude Code to try it for real.

```sh
npm ci        # or: make deps
make build
```

## Commands

`make help` lists every target.

| To | Command |
| --- | --- |
| Compile | `make build` |
| Type-check (fast) | `make typecheck` |
| Unit tests (~2 s) | `make test-unit` |
| Reporter tests (~2–3 min) | `make test-reporter` (filter: `make test-reporter FILTER="text"`) |
| Everything, before calling a change done | `make check` (types + unit + reporter) |
| Package the `.vsix` files (`win32-x64` and `win32-arm64`) | `make package` |
| Install in your VS Code | `make install` (packages and installs; reload the window to see it) |
| Uninstall | `make uninstall` |
| Cut a release | `make release` (`PART=minor` / `PART=major` / `VERSION=X.Y.Z`; `DRY=1` previews); see [Releasing](#releasing) |
| Reporter log | `make logs` (`LINES=200`); requires `PROJECTS_MONITOR_DEBUG=1` |
| Time tracking diagnostics | `make time-check` (`SINCE=2h\|HH:mm\|date`, `PROJECT=`, `FROM=`, `TO=`, `CSV=`); only reads `time\` |
| Development hooks | `make dev-hooks` / `make dev-hooks-remove` (only this repository's `.claude/settings.local.json`) |
| Try a clean installation | `make clean-test` (isolated VS Code with a fake profile in `%TEMP%`); `make clean-test-remove` closes it and deletes everything |
| Demo data for the README captures | `make demo` (`SCENARIO=quick-pick`, `SIZE=1280x800`), `make demo-trigger` (`DELAY=8`), `make demo-remove` |
| Compile on save | `make watch` |
| Follow the reporter log | `make logs-follow` |
| Clean `out/` | `make clean` |

While iterating: if you only touched `src/`, `make typecheck` + `make test-unit` are
enough; if you touched `scripts/reporter.ps1`, run `make test-reporter`. Run `make check`
at the end.

### Continuous integration

Every push to `main` and every pull request runs
[`.github/workflows/ci.yml`](.github/workflows/ci.yml) on `windows-latest` (D66): the same
type-check, unit tests and reporter tests as `make check`, then `make package`. It also
checks that each `.vsix` contains only allowlisted files: if you add a file the extension
needs at runtime, add it to the allowlist in
[`scripts/check-package.ps1`](scripts/check-package.ps1). The two `.vsix` files are kept as
the run's `vsix` artifact. Dependabot opens one grouped pull request a month for the
devDependencies and another for the actions.

### Trying changes for real

- **Extension:** `make install`, then reload the VS Code window.
- **Reporter with real Claude Code sessions:** `make dev-hooks` copies your working
  `scripts/reporter.ps1` over the installed reporter
  (`%USERPROFILE%\.claude\projects-monitor\reporter.ps1`) and registers the hooks in this
  repository's `.claude/settings.local.json` (not in your global settings), with the
  debug log on for sessions opened in this repository. Running it again updates the
  copy. Look at the result with `make logs` and in the tree. `make dev-hooks-remove`
  removes the hooks.
- **First-run experience:** `make clean-test` opens an isolated VS Code with a fake user
  profile (a name with spaces and non-ASCII characters) and the packaged `.vsix`
  installed, without touching your real settings. `make clean-test-remove` closes it,
  deletes everything and checks that your real `settings.json` didn't change.
- **README captures:** `make demo` opens another isolated VS Code (in
  `%PUBLIC%\projects-monitor-demo`, so no user name shows up in tooltips) with demo
  projects, sessions, a running timer and two weeks of hours, and prints what to capture.
  `SCENARIO=quick-pick` adds a *Needs answer* session for `Ctrl+Alt+M`. `make demo-trigger`
  alerts the demo permission again: the notification if the demo window has focus; with
  `DELAY=8` and the focus elsewhere, the Windows toast. Times are relative to when it ran:
  run it again right before capturing. `make demo-remove` closes it and deletes everything.

## Repository layout

- `src/core/`: pure logic, **without importing `vscode`** (D26), testable with
  `node:test`. UI texts go in `src/core/strings.ts`, through the injectable translator
  (D36).
- `src/*.ts`: integration with the VS Code API (tree, status bar, notifications, window
  registry, commands).
- `scripts/reporter.ps1`: the reporter the hooks run. `scripts/alert.ps1`: toast and
  sound. `scripts/test-reporter.ps1`: the reporter tests. `scripts/check-package.ps1`:
  the `.vsix` contents allowlist (CI and release).
- `scripts/time-check.js`, `scripts/install-dev-hooks.js`, `scripts/clean-test.js`,
  `scripts/demo-scenario.js`, `scripts/release.js`: development tools; not packaged.
- `test/unit/*.test.ts`: unit tests (compiled to `out/test/unit/`).
- `test/fixtures/`: sample hook events and session files.
- `media/`: icons and the walkthrough texts.
- `docs/`: architecture, decisions, roadmap, archived spikes and the README images (not
  packaged).

## Conventions

- **Language:** everything in English (D59): UI, states, JSON keys, commits, comments,
  tests and documentation.
- **No runtime dependencies.** `dependencies` stays empty. The only devDependencies
  allowed are `typescript`, `@types/*`, `@vscode/vsce` (packaging and Marketplace
  publishing), `ovsx` (Open VSX publishing) and `@vscode/test-electron` (integration
  tests). No Pester, mocha or bundlers: unit tests
  use `node:test` and the reporter tests are a script of our own.
- **No network:** no telemetry, no HTTP, no external calls. Everything is local.
- **Never store the text of the user's prompts**, not in the state, the time logs or the
  debug log.
- **Security:** hooks run with the user's permissions. The reporter never executes
  anything that comes from its input JSON: it only copies bounded fields to its own file.
- **Reporter (PowerShell 5.1):** never writes to stdout, always exits with 0, writes with
  tmp + `File.Replace` inside the per-session lock, UTF-8 without BOM, no `Add-Type`. Read
  [architecture §3.3, §4 and §5](docs/architecture.md#3-state-machine) before changing it.
- **Schema versioning:** every file carries an integer version; the extension migrates on
  read and never writes a version it doesn't understand (architecture §4.4).
- **Tests:** new unit tests for new logic in `src/core/`; new cases in
  `scripts/test-reporter.ps1` for reporter changes.
- **Settings:** add new ones to `package.json` (`contributes.configuration`) with their
  text in `package.nls.json`.
- **Comments** cite decisions (`Dnn`), spikes (`spike Snn`) and architecture sections
  (`architecture.md N.M`).
- **Commits:** short, imperative, with a conventional prefix (`feat:`, `fix:`,
  `refactor:`, `docs:`, `test:`, `chore:`).

## Changelog and versions

Versions follow [SemVer](https://semver.org/), always plain `X.Y.Z` (the Marketplace
rejects suffixes such as `-beta.1`). [CHANGELOG.md](CHANGELOG.md) is written by hand in
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format, and the Marketplace
shows it. Every change a user would notice adds a line under `## [Unreleased]`, in the
matching group (`Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, `Security`), written
for users: what changed for them, not how. Internal changes (refactors, tests, tooling)
don't go in it.

### Releasing

With a clean working tree on `main`:

```sh
make release DRY=1          # preview the new version and CHANGELOG.md
make release                # patch; or PART=minor, PART=major, VERSION=X.Y.Z
git push --follow-tags      # publishes: the tag runs the release workflow
```

`make release` bumps `package.json` and `package-lock.json`, moves the `[Unreleased]`
notes to a `## [X.Y.Z] - YYYY-MM-DD` section, updates the compare links, commits
(`chore: release vX.Y.Z`) and creates the annotated tag `vX.Y.Z`. It never pushes. It
stops if the tree is dirty, `[Unreleased]` is empty or the tag already exists. The first
release is `make release VERSION=0.1.0` (the version `package.json` already has).
`make release-notes VERSION=X.Y.Z` prints a version's section (the GitHub Release body).

Pushing the tag runs [`.github/workflows/release.yml`](.github/workflows/release.yml)
(D69): it checks that the tag matches `package.json`, runs the CI checks, packages both
`.vsix` files once and publishes those same files to the Marketplace and Open VSX
(trusted publishing, no stored secrets), then creates the GitHub Release with the
CHANGELOG section. If a step fails, fix the cause and run the workflow by hand
(*Actions → Release → Run workflow*) with the same tag: it reuses the Release's files if
it already exists, and the stores skip a version they already have.

## Decisions

Before changing behavior, look up the related decision in
[docs/decisions.md](docs/decisions.md). If your change contradicts a decision, revise its
row (with the date); if it adds one, append a new row with the next number. Update the
affected section of [docs/architecture.md](docs/architecture.md) in the same change.

## Reporting bugs

Use the *Bug report* issue form: it asks for the extension version, your Claude Code
version and the output of **Projects Monitor: Check Setup**. If the problem is in the
reporter, the debug log helps (see *Troubleshooting* in the
[README](README.md#troubleshooting)); it contains no prompts, but it can contain paths.

Security problems go through a private report, never a public issue: see
[SECURITY.md](SECURITY.md).
