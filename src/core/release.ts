// Release helpers (D65): SemVer bumps and the Keep a Changelog transformation that
// `make release` applies to CHANGELOG.md. Pure functions; used by scripts/release.js
// (a development tool) and excluded from the .vsix.

export type BumpPart = 'patch' | 'minor' | 'major';

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Parses a plain `X.Y.Z` (the Marketplace rejects pre-release suffixes, D65). */
export function parseVersion(v: string): [number, number, number] | null {
  const m = SEMVER.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) throw new Error(`Invalid version: ${!pa ? a : b}`);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export function bumpVersion(current: string, part: BumpPart): string {
  const p = parseVersion(current);
  if (!p) throw new Error(`Invalid version: ${current}`);
  const [maj, min, pat] = p;
  if (part === 'major') return `${maj + 1}.0.0`;
  if (part === 'minor') return `${maj}.${min + 1}.0`;
  return `${maj}.${min}.${pat + 1}`;
}

const UNRELEASED = /^## \[Unreleased\][^\S\r\n]*$/im;
const SECTION = /^## \[/m;
const LINK_DEFS = /^\[[^\]]+\]:\s/m;

/** The text of the `## [heading]` section, without its heading line; null if missing. */
function findSection(text: string, heading: string): { start: number; bodyStart: number; end: number } | null {
  let re = UNRELEASED;
  if (heading !== 'Unreleased') {
    // Only a validated X.Y.Z reaches the RegExp (CodeQL js/regex-injection): its parts
    // are digits, so nothing in them needs escaping.
    const p = parseVersion(heading);
    if (!p) return null;
    re = new RegExp(`^## \\[${p.join('\\.')}\\][^\\r\\n]*$`, 'm');
  }
  const m = re.exec(text);
  if (!m) return null;
  const bodyStart = m.index + m[0].length;
  const rest = text.slice(bodyStart);
  const next = SECTION.exec(rest);
  const links = LINK_DEFS.exec(rest);
  let end = text.length;
  if (next) end = Math.min(end, bodyStart + next.index);
  if (links) end = Math.min(end, bodyStart + links.index);
  return { start: m.index, bodyStart, end };
}

/** Release notes of a version (for the GitHub Release body, roadmap step 10). */
export function changelogSection(text: string, version: string): string | null {
  const s = findSection(text, version);
  return s ? text.slice(s.bodyStart, s.end).trim() : null;
}

/** Versions with a section, newest first as they appear in the file. */
export function releasedVersions(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)) out.push(m[1]);
  return out;
}

/**
 * Moves the `[Unreleased]` notes to a new `## [version] - date` section, leaves an empty
 * `[Unreleased]` and rewrites the compare links at the bottom (Keep a Changelog 1.1.0).
 * `repoUrl` is the GitHub repository (package.json `repository.url`, without `.git`).
 */
export function releaseChangelog(text: string, version: string, date: string, repoUrl: string): string {
  if (!parseVersion(version)) throw new Error(`Invalid version: ${version}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Invalid date: ${date}`);
  const s = findSection(text, 'Unreleased');
  if (!s) throw new Error('CHANGELOG.md has no "## [Unreleased]" section.');
  const notes = text.slice(s.bodyStart, s.end).trim();
  if (!notes) throw new Error('The [Unreleased] section of CHANGELOG.md is empty: nothing to release.');
  const previous = releasedVersions(text);
  if (previous.includes(version)) throw new Error(`CHANGELOG.md already has a section for ${version}.`);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const nl = (str: string) => str.replace(/\r?\n/g, eol);

  const head = text.slice(0, s.start);
  let tail = text.slice(s.end).replace(/^\s+/, '');
  const section = `## [Unreleased]${eol}${eol}## [${version}] - ${date}${eol}${eol}${nl(notes)}${eol}${eol}`;

  // Compare links: [Unreleased] points from the new tag to HEAD; the new version, from the
  // previous tag (or to its tag page if it is the first one).
  const repo = repoUrl.replace(/\.git$/, '').replace(/\/+$/, '');
  const prev = previous[0];
  const versionLink = prev
    ? `[${version}]: ${repo}/compare/v${prev}...v${version}`
    : `[${version}]: ${repo}/releases/tag/v${version}`;
  const unreleasedLink = `[Unreleased]: ${repo}/compare/v${version}...HEAD`;
  const linkRe = /^\[Unreleased\]:[^\r\n]*$/im;
  if (linkRe.test(tail)) {
    tail = tail.replace(linkRe, `${unreleasedLink}${eol}${versionLink}`);
  } else {
    tail = tail.replace(/\s*$/, '');
    tail = `${tail}${tail ? eol + eol : ''}${unreleasedLink}${eol}${versionLink}${eol}`;
  }
  if (!tail.endsWith(eol)) tail += eol;
  return head + section + tail;
}
