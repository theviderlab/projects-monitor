# Roadmap — Phase 6: publishing

Prepare the extension for the VS Code Marketplace and Open VSX. This file only tracks
what is left of Phase 6; it is deleted when the phase closes, and later work is tracked
in GitHub issues. Every step that contradicts or adds a decision updates
[`decisions.md`](decisions.md) in the same change.

## Done

1. **Prior decisions** (2026-11-28): publish (D57), publisher `theviderlab` (D58), MIT,
   everything in English (D59), Marketplace and Open VSX, version `0.1.0`.
2. **Cleanup** (2026-11-28): code, tests, fixtures and tools in English; spikes archived;
   no personal data in the tree. The commit history contains client project names and
   user paths, so the public repository starts with a fresh history (step 8).
3. **Manifest and packaging** (2026-11-28, D60).
4. **First-run experience** (2026-11-29, D61–D63, architecture §2.5).
5. **Documentation** (2026-11-29, D64): `README.md`, `docs/architecture.md`,
   `docs/decisions.md`, this file, `CONTRIBUTING.md`, `CLAUDE.md` in English and the
   spikes translated; `IDEA.md` and `development.md` removed.
5b. **README images** (2026-11-29): real captures with demo data in `docs/images/`,
    set up with `make demo` (CONTRIBUTING.md, *Trying changes for real*).
6. **Versions and changelog** (2026-11-29, D65): `CHANGELOG.md` with the `0.1.0` notes
   under `[Unreleased]`; `make release` and `make release-notes` (CONTRIBUTING.md,
   *Releasing*). The `v0.1.0` tag is created in the public repository (step 8), with
   `make release VERSION=0.1.0` right before step 9.
7. **CI** (2026-11-29, D66): `.github/workflows/ci.yml` (types, unit and reporter tests,
   packaging, `.vsix` contents check, artifact) and `.github/dependabot.yml`. This
   repository has no remote: the first real run is the first push of step 8.

## Pending

8. **Public repository** (D67). Done: `SECURITY.md`, the *Bug report* and *Feature
   request* issue forms and `config.yml`. Left: move this `.git` to a backup outside the
   project, `git init` with the noreply email, one initial commit with the clean tree;
   create `theviderlab/projects-monitor` as private, push, set description, topics,
   ruleset, security features and features off; check the first CI run and the contents
   on the web, then make it public and turn on private vulnerability reporting.
9. **First release, by hand:** publisher registration and Azure DevOps token, Open VSX
   namespace, `vsce publish` and `ovsx publish` of `0.1.0`, and a GitHub Release with the
   `.vsix` files.
10. **Automated release:** a `v*` tag triggers a workflow that builds the per-platform
    `.vsix` files, creates the GitHub Release with the CHANGELOG section and publishes to
    the Marketplace (`VSCE_PAT`) and Open VSX (`OVSX_PAT`).

## Acceptance criteria

1. On a clean Windows machine, installing from the Marketplace, accepting
   **Install Hooks** and opening a Claude Code session shows the session in the tree
   without any step that isn't in the README.
2. Uninstalling the extension leaves `~/.claude/settings.json` without our hooks.
3. The published `.vsix` doesn't include `src/`, `test/`, `docs/`, spikes or development
   tools, and the public repository contains no personal data (not even in its history).
4. CI passes on a PR, and a `v*` tag publishes the version to the Marketplace, Open VSX
   and GitHub Releases.
5. The Marketplace doesn't offer it on Mac or Linux.
