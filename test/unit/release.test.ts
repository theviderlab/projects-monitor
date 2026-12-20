import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  bumpVersion, changelogSection, compareVersions, parseVersion, releaseChangelog, releasedVersions,
} from '../../src/core/release';

const REPO = 'https://github.com/theviderlab/projects-monitor.git';
const HEADER = '# Changelog\n\nIntro.\n\n';

test('parseVersion accepts only plain X.Y.Z', () => {
  assert.deepEqual(parseVersion('0.1.0'), [0, 1, 0]);
  assert.deepEqual(parseVersion('10.20.30'), [10, 20, 30]);
  assert.equal(parseVersion('1.0.0-beta.1'), null);
  assert.equal(parseVersion('01.0.0'), null);
  assert.equal(parseVersion('1.0'), null);
});

test('bumpVersion and compareVersions', () => {
  assert.equal(bumpVersion('0.1.9', 'patch'), '0.1.10');
  assert.equal(bumpVersion('0.1.9', 'minor'), '0.2.0');
  assert.equal(bumpVersion('0.9.3', 'major'), '1.0.0');
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0', '1.0.1'), -1);
  assert.throws(() => bumpVersion('x', 'patch'));
});

test('first release: moves the notes and links the tag page', () => {
  const text = `${HEADER}## [Unreleased]\n\nFirst.\n\n### Added\n\n- A thing.\n`;
  const out = releaseChangelog(text, '0.1.0', '2026-12-01', REPO);
  assert.equal(out, `${HEADER}## [Unreleased]\n\n## [0.1.0] - 2026-12-01\n\nFirst.\n\n### Added\n\n- A thing.\n\n`
    + '[Unreleased]: https://github.com/theviderlab/projects-monitor/compare/v0.1.0...HEAD\n'
    + '[0.1.0]: https://github.com/theviderlab/projects-monitor/releases/tag/v0.1.0\n');
});

test('later release: compares with the previous tag and keeps older links', () => {
  const first = releaseChangelog(`${HEADER}## [Unreleased]\n\n- One.\n`, '0.1.0', '2026-12-01', REPO);
  const withNotes = first.replace('## [Unreleased]\n', '## [Unreleased]\n\n### Fixed\n\n- Two.\n');
  const out = releaseChangelog(withNotes, '0.1.1', '2026-12-05', REPO);
  assert.deepEqual(releasedVersions(out), ['0.1.1', '0.1.0']);
  assert.equal(changelogSection(out, '0.1.1'), '### Fixed\n\n- Two.');
  assert.equal(changelogSection(out, '0.1.0'), '- One.');
  assert.equal(changelogSection(out, 'Unreleased'), '');
  assert.match(out, /^\[Unreleased\]: .*\/compare\/v0\.1\.1\.\.\.HEAD$/m);
  assert.match(out, /^\[0\.1\.1\]: .*\/compare\/v0\.1\.0\.\.\.v0\.1\.1$/m);
  assert.match(out, /^\[0\.1\.0\]: .*\/releases\/tag\/v0\.1\.0$/m);
});

test('keeps CRLF line endings', () => {
  const text = `${HEADER}## [Unreleased]\n\n- One.\n`.replace(/\n/g, '\r\n');
  const out = releaseChangelog(text, '0.1.0', '2026-12-01', REPO);
  assert.ok(!/[^\r]\n/.test(out), 'every line ends with CRLF');
  assert.equal(changelogSection(out, '0.1.0'), '- One.');
});

test('refuses an empty or missing Unreleased, a repeated version and bad input', () => {
  assert.throws(() => releaseChangelog(`${HEADER}## [Unreleased]\n\n`, '0.1.0', '2026-12-01', REPO), /empty/);
  assert.throws(() => releaseChangelog(HEADER, '0.1.0', '2026-12-01', REPO), /no "## \[Unreleased\]"/);
  const released = releaseChangelog(`${HEADER}## [Unreleased]\n\n- One.\n`, '0.1.0', '2026-12-01', REPO);
  const again = released.replace('## [Unreleased]\n', '## [Unreleased]\n\n- Two.\n');
  assert.throws(() => releaseChangelog(again, '0.1.0', '2026-12-02', REPO), /already has a section/);
  assert.throws(() => releaseChangelog(again, '0.2.0-rc.1', '2026-12-02', REPO), /Invalid version/);
  assert.throws(() => releaseChangelog(again, '0.2.0', '2/12/2026', REPO), /Invalid date/);
});

test('changelogSection returns null for a heading that is not X.Y.Z', () => {
  const text = `${HEADER}## [Unreleased]\n\n- One.\n\n## [0.1.0] - 2026-01-01\n\n- Zero.\n`;
  assert.equal(changelogSection(text, '0.1.*'), null);
  assert.equal(changelogSection(text, '(a+)+$'), null);
  assert.equal(changelogSection(text, '0.1.0-beta'), null);
});

test('changelogSection returns null for an unknown version', () => {
  assert.equal(changelogSection(`${HEADER}## [Unreleased]\n\n- One.\n`, '9.9.9'), null);
});
