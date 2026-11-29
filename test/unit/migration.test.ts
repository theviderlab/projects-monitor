import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { hooksOffer, settingsToMigrate } from '../../src/core/migration';

test('settingsToMigrate copies only old global values whose new key is unset', () => {
  const old: Record<string, unknown> = { workspacesFolder: 'C:\\ws', focusIdleMinutes: 5, staleMinutes: 30 };
  const now: Record<string, unknown> = { staleMinutes: 45 };
  const keys = ['projectsMonitor.workspacesFolder', 'projectsMonitor.focusIdleMinutes', 'projectsMonitor.staleMinutes', 'projectsMonitor.toast'];
  assert.deepEqual(
    settingsToMigrate(keys, (k) => old[k], (k) => now[k]),
    ['workspacesFolder', 'focusIdleMinutes'],
  );
});

test('settingsToMigrate keeps falsy old values (false, 0, empty list)', () => {
  const old: Record<string, unknown> = { toast: false, pollInterval: 0, priorityProjects: [] };
  assert.deepEqual(
    settingsToMigrate(['toast', 'pollInterval', 'priorityProjects'], (k) => old[k], () => undefined),
    ['toast', 'pollInterval', 'priorityProjects'],
  );
});

test('every contributed setting uses the projectsMonitor. prefix', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
  for (const key of Object.keys(pkg.contributes.configuration.properties)) {
    assert.ok(key.startsWith('projectsMonitor.'), key);
  }
});

test('hooksOffer: update when outdated, reinstall when missing after an install', () => {
  assert.equal(hooksOffer('outdated', true, true), 'update');
  assert.equal(hooksOffer('outdated', false, false), 'update');
  assert.equal(hooksOffer('none', true, false), 'reinstall');
  assert.equal(hooksOffer('none', true, true), null, 'declined or removed with the command');
  assert.equal(hooksOffer('current', true, false), null);
});

test('hooksOffer: setup once on a first install (D63)', () => {
  assert.equal(hooksOffer('none', false, false), 'setup');
  assert.equal(hooksOffer('none', false, false, true), null, 'already offered: the welcome view and walkthrough remain');
  assert.equal(hooksOffer('none', false, true), null, "Don't Ask Again / Uninstall Hooks");
  assert.equal(hooksOffer('none', true, false, true), 'reinstall', 'the reinstall offer does not depend on the setup flag');
  assert.equal(hooksOffer('current', false, false), null);
});
