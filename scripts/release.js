// Cut a release (development tool, D65): bumps package.json and package-lock.json, moves
// the [Unreleased] notes of CHANGELOG.md to a dated section, commits and creates the
// annotated tag vX.Y.Z. Never pushes: pushing the tag is what publishes (roadmap step 10).
//
// Usage: node scripts/release.js [patch|minor|major|X.Y.Z] [--dry-run]
//        node scripts/release.js --notes X.Y.Z   (prints that version's CHANGELOG section)
// An explicit X.Y.Z may equal the current version only if it was never tagged (the first
// release, 0.1.0). Requires `npm run build` (make release does it) and a clean tree.
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const R = require(path.join(ROOT, 'out', 'src', 'core', 'release'));
const CHANGELOG = path.join(ROOT, 'CHANGELOG.md');
const PKG = path.join(ROOT, 'package.json');

function fail(msg) {
  console.error(`release: ${msg}`);
  process.exit(1);
}

function git(args, opts = {}) {
  return (execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', ...opts }) || '').trim();
}

function localDate() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const positional = args.filter((a) => !a.startsWith('--'));
const text = fs.readFileSync(CHANGELOG, 'utf8');

if (args.includes('--notes')) {
  const v = positional[0];
  if (!v) fail('--notes needs a version.');
  const notes = R.changelogSection(text, v.replace(/^v/, ''));
  if (notes === null) fail(`CHANGELOG.md has no section for ${v}.`);
  process.stdout.write(notes + '\n');
  process.exit(0);
}

const pkg = JSON.parse(fs.readFileSync(PKG, 'utf8'));
const current = pkg.version;
const target = positional[0] || 'patch';
let version;
if (['patch', 'minor', 'major'].includes(target)) {
  version = R.bumpVersion(current, target);
} else if (R.parseVersion(target)) {
  version = target;
  if (R.compareVersions(version, current) < 0) fail(`${version} is lower than the current ${current}.`);
} else {
  fail(`"${target}" is not patch, minor, major or X.Y.Z (no suffixes: the Marketplace rejects them).`);
}
const tag = `v${version}`;

if (git(['tag', '--list', tag])) fail(`the tag ${tag} already exists.`);
if (version === current && R.releasedVersions(text).length > 0) {
  fail(`${version} is the current version and there are earlier releases; use patch, minor or major.`);
}
const dirty = git(['status', '--porcelain']);
if (dirty && !dryRun) fail(`the working tree has uncommitted changes:\n${dirty}`);

const repoUrl = (pkg.repository && (pkg.repository.url || pkg.repository)) || '';
if (!/^https:\/\/github\.com\//.test(repoUrl)) fail('package.json has no GitHub repository.url.');
let updated;
try {
  updated = R.releaseChangelog(text, version, localDate(), repoUrl);
} catch (e) {
  fail(e.message);
}

if (dryRun) {
  console.log(`Would release ${current} -> ${version} (tag ${tag}). New CHANGELOG.md:\n`);
  console.log(updated);
  if (dirty) console.log('\nNote: the working tree has uncommitted changes; a real run would stop.');
  process.exit(0);
}

fs.writeFileSync(CHANGELOG, updated);
if (version !== current) {
  execFileSync('npm', ['version', version, '--no-git-tag-version'], { cwd: ROOT, stdio: 'inherit', shell: true });
}
git(['add', 'CHANGELOG.md', 'package.json', 'package-lock.json']);
git(['commit', '-m', `chore: release ${tag}`], { stdio: 'inherit' });
git(['tag', '-a', tag, '-m', tag]);
console.log(`\nReleased ${tag} locally (commit and tag). Review it, then publish with:\n  git push --follow-tags`);
