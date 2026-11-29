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
   packaging, `.vsix` contents check, artifact) and `.github/dependabot.yml`. The first
   run (step 8) found a Check Setup bug with an inherited `PSModulePath` (D62).
8. **Public repository** (2026-11-29, D67):
   [github.com/theviderlab/projects-monitor](https://github.com/theviderlab/projects-monitor),
   from a single initial commit; `SECURITY.md`, issue forms, ruleset on `main`, secret
   scanning with push protection, Dependabot alerts and private vulnerability reporting.
   The private history is archived outside the project.

## Pending

9. **First release, by hand (D68):** no Azure DevOps token (global PATs are retired on
   2026-12-01). In order:
   1. Done: publisher `theviderlab` on the Marketplace; Eclipse account linked to GitHub
      and the Open VSX Publisher Agreement.
   2. Done: `make release VERSION=0.1.0` (commit and tag) and `make package`.
   3. Done: both `.vsix` files uploaded on the Marketplace management page, validated
      and public (2026-11-29).
   4. Done: `git push --follow-tags`; GitHub Release `v0.1.0` with `make release-notes`
      and both `.vsix` files (2026-11-29).
   5. Done: acceptance criteria 1, 2 and 5 checked with the Marketplace build
      (2026-11-29).
   6. Open VSX: no personal tokens any more; waiting for the namespace claim
      ([EclipseFdn/open-vsx.org#16474](https://github.com/EclipseFdn/open-vsx.org/issues/16474)),
      then publish the same `0.1.0` files by whatever path Open VSX offers (trusted
      publishing may come with step 10).
10. **Automated release:** a `v*` tag triggers a workflow that builds the per-platform
    `.vsix` files, creates the GitHub Release with the CHANGELOG section and publishes to
    the Marketplace with Trusted Publishing (`vsce publish --oidc`, a policy on the
    publisher for this repository and workflow, no stored secret) and to Open VSX
    (`OVSX_PAT`, or Open VSX trusted publishing if it is available by then).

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
