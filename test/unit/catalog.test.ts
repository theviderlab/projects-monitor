import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  associate,
  buildCatalogTree,
  CatalogProject,
  expandFolderSetting,
  makeProject,
  parseWorkspaceFolders,
  projectPickOrder,
  readCatalog,
  remoteLabel,
  stripJsonc,
  windowTreeTarget,
} from '../../src/core/catalog';
import { CatalogStore } from '../../src/core/catalogStore';
import { chooseTarget, RegistryEntry } from '../../src/core/navigation';
import { groupByProject, normalizePath } from '../../src/core/projects';
import { ReportedState, SessionRecord, SessionView } from '../../src/core/types';

const WS_DIR = 'C:\\ws';

function rec(id: string, projectDir: string | null, extra: Partial<SessionRecord> = {}, state: ReportedState = 'idle'): SessionRecord {
  return {
    version: 1, sessionId: id, projectDir, projectName: projectDir ? path.win32.basename(projectDir) : null,
    cwd: null, sessionTitle: null, model: null, permissionMode: null, state, reason: null, tool: null,
    message: null, lastAssistantMessage: null, lastEvent: null, promptId: null, transcriptPath: null, createdAt: null,
    updatedAt: new Date(1000).toISOString(), updatedAtMs: 1000, backgroundTasks: 0,
    host: { termProgram: null, windowId: null, claudePid: null, claudeStartedAt: null, parentPid: null },
    ...extra,
  };
}

const view = (r: SessionRecord, state = r.state as SessionView['state']): SessionView => ({ record: r, state, derived: null });

/** Project with folders given as `path` in the JSON (absolute or relative to C:\ws). */
function proj(name: string, folders: string[]): CatalogProject {
  const file = path.win32.join(WS_DIR, `${name}.code-workspace`);
  return makeProject(file, JSON.stringify({ folders: folders.map((p) => ({ path: p })) }));
}

const sorted = (...ps: CatalogProject[]) => [...ps].sort((a, b) => a.name.localeCompare(b.name));
const noRegistry = new Map<string, RegistryEntry>();

// --- JSONC ---

test('stripJsonc: comments and trailing commas outside strings', () => {
  const text = `\ufeff{
    // line comment
    "folders": [
      { "path": "a//b", }, /* bloque */
      { "path": "c/*d*/", "name": "x,]" },
    ],
    "settings": { "url": "http://x" , },
  }`;
  assert.deepEqual(JSON.parse(stripJsonc(text)), {
    folders: [{ path: 'a//b' }, { path: 'c/*d*/', name: 'x,]' }],
    settings: { url: 'http://x' },
  });
});

test('stripJsonc: escapes inside strings do not end the string', () => {
  assert.deepEqual(JSON.parse(stripJsonc('{"p": "C:\\\\dir\\"//no", }')), { p: 'C:\\dir"//no' });
});

test('parseWorkspaceFolders: relative paths against the file folder, absolute and file: uri', () => {
  const r = parseWorkspaceFolders(
    JSON.stringify({
      folders: [
        { path: 'proj-a' },
        { path: '../other/proj-b' },
        { path: 'D:\\abs\\proj-c' },
        { uri: 'file:///e%3A/uri/proj-d' },
        { uri: 'vscode-remote://ssh/x' },
        { name: 'no path' },
      ],
    }),
    'C:\\ws\\x.code-workspace',
  );
  assert.equal(r.error, null);
  assert.deepEqual(r.folders, ['C:\\ws\\proj-a', 'C:\\other\\proj-b', 'D:\\abs\\proj-c', 'e:\\uri\\proj-d']);
});

test('parseWorkspaceFolders: remoteAuthority (D38) → remote folders for display only, none to associate', () => {
  const r = parseWorkspaceFolders(
    `{
      // local workspace that opens in WSL
      "remoteAuthority": "wsl+Ubuntu-24.04",
      "folders": [
        { "uri": "vscode-remote://wsl%2Bubuntu-24.04/home/dev/src/acme-api" },
        { "path": "/home/dev/other" },
      ],
    }`,
    'C:\\ws\\acme (WSL).code-workspace',
  );
  assert.equal(r.error, null);
  assert.equal(r.remote, 'wsl+Ubuntu-24.04');
  assert.deepEqual(r.folders, []);
  assert.deepEqual(r.remoteFolders, ['/home/dev/src/acme-api', '/home/dev/other']);

  const local = parseWorkspaceFolders('{ "folders": [ { "path": "a" } ] }', 'C:\\ws\\x.code-workspace');
  assert.equal(local.remote, null);
  assert.deepEqual(local.remoteFolders, []);
});

test('remoteLabel: WSL, SSH, unknown and without +', () => {
  assert.equal(remoteLabel('wsl+Ubuntu-24.04'), 'WSL: Ubuntu-24.04');
  assert.equal(remoteLabel('ssh-remote+my%2Dhost'), 'SSH: my-host');
  assert.equal(remoteLabel('tunnel+box'), 'tunnel: box');
  assert.equal(remoteLabel('weird'), 'weird');
});

test('associate: a remote workspace never takes Windows sessions by folder', () => {
  const remote = makeProject(
    'C:\\ws\\remote.code-workspace',
    JSON.stringify({ remoteAuthority: 'wsl+Ubuntu', folders: [{ path: 'C:\\code\\alpha' }] }),
  );
  assert.equal(associate(rec('1', 'C:\\code\\alpha'), [remote], noRegistry), null);
});

test('parseWorkspaceFolders: invalid JSONC → error, no folders', () => {
  const r = parseWorkspaceFolders('{ "folders": [ { "path": "a" ', 'C:\\ws\\x.code-workspace');
  assert.deepEqual(r.folders, []);
  assert.ok(r.error);
  assert.equal(makeProject('C:\\ws\\Broken.code-workspace', '[1,2]').error, 'Not a JSON object');
  assert.equal(makeProject('C:\\ws\\Broken.code-workspace', '[1,2]').name, 'Broken');
});

// --- Association ---

test('associate: exact folder, subfolder and no match', () => {
  const a = proj('alpha', ['C:\\code\\alpha']);
  const ps = sorted(a);
  assert.equal(associate(rec('1', 'C:\\code\\alpha'), ps, noRegistry), a);
  assert.equal(associate(rec('2', 'c:\\CODE\\Alpha\\src\\'), ps, noRegistry), a);
  assert.equal(associate(rec('3', 'C:\\code\\alphabet'), ps, noRegistry), null);
  assert.equal(associate(rec('4', null), ps, noRegistry), null);
});

test('associate: nested folders → the most specific wins', () => {
  const mono = proj('mono', ['C:\\code']);
  const inner = proj('zeta-inner', ['C:\\code\\inner']);
  const ps = sorted(mono, inner);
  assert.equal(associate(rec('1', 'C:\\code\\inner\\pkg'), ps, noRegistry), inner);
  assert.equal(associate(rec('2', 'C:\\code\\other'), ps, noRegistry), mono);
});

test('associate: relative paths in the .code-workspace', () => {
  const rel = proj('rel', ['..\\code\\rel-proj']); // C:\ws\..\code\rel-proj = C:\code\rel-proj
  assert.equal(associate(rec('1', 'C:\\code\\rel-proj'), [rel], noRegistry), rel);
});

test('associate: folder in two workspaces → the registry decides; otherwise, the first by name', () => {
  const b = proj('beta', ['C:\\code\\shared']);
  const a = proj('alpha', ['C:\\code\\shared']);
  const ps = sorted(a, b);
  assert.equal(associate(rec('1', 'C:\\code\\shared'), ps, noRegistry), a);

  const registry = new Map<string, RegistryEntry>([
    ['w1', { windowId: 'w1', pid: 1, workspaceFile: 'c:\\WS\\beta.code-workspace', folders: [] }],
  ]);
  const withWindow = rec('2', 'C:\\code\\shared', { host: { ...rec('x', null).host, windowId: 'w1' } });
  assert.equal(associate(withWindow, ps, registry), b);
});

test('associate: the registry wins even if projectDir is outside the workspace; window outside the catalog → by folder', () => {
  const a = proj('alpha', ['C:\\code\\alpha']);
  const b = proj('beta', ['C:\\code\\beta']);
  const ps = sorted(a, b);
  const registry = new Map<string, RegistryEntry>([
    ['w1', { windowId: 'w1', pid: 1, workspaceFile: 'C:\\ws\\beta.code-workspace', folders: [] }],
    ['w2', { windowId: 'w2', pid: 2, workspaceFile: 'C:\\elsewhere\\x.code-workspace', folders: [] }],
    ['w3', { windowId: 'w3', pid: 3, workspaceFile: null, folders: ['C:\\code\\alpha'] }],
  ]);
  const host = (windowId: string) => ({ host: { ...rec('x', null).host, windowId } });
  assert.equal(associate(rec('1', 'C:\\code\\alpha', host('w1')), ps, registry), b);
  assert.equal(associate(rec('2', 'C:\\code\\alpha', host('w2')), ps, registry), a);
  assert.equal(associate(rec('3', 'C:\\code\\alpha', host('w3')), ps, registry), a);
  assert.equal(associate(rec('4', 'C:\\code\\alpha', host('gone')), ps, registry), a);
});

test('associate: invalid JSONC → no folders, the session is not associated', () => {
  const broken = makeProject('C:\\ws\\broken.code-workspace', '{ "folders": [ { "path": "C:\\\\code\\\\x" } ');
  assert.equal(associate(rec('1', 'C:\\code\\x'), [broken], noRegistry), null);
});

// --- Tree ---

test('buildCatalogTree: all projects, Other by folder, ended only next to current ones (D29, D30)', () => {
  const a = proj('alpha', ['C:\\code\\alpha']);
  const b = proj('beta', ['C:\\code\\beta']);
  const c = proj('gamma', ['C:\\code\\gamma']);
  const views = [
    view(rec('a1', 'C:\\code\\alpha', {}, 'ended')),
    view(rec('a2', 'C:\\code\\alpha', {}, 'needs_permission')),
    view(rec('b1', 'C:\\code\\beta', {}, 'ended')),
    view(rec('o1', 'C:\\tmp\\scratch', {}, 'working')),
    view(rec('o2', 'C:\\tmp\\old', {}, 'ended')),
  ];
  const registry = new Map<string, RegistryEntry>([
    ['w', { windowId: 'w', pid: 1, workspaceFile: 'C:\\ws\\gamma.code-workspace', folders: [] }],
  ]);
  const t = buildCatalogTree(views, sorted(c, a, b), registry);
  assert.deepEqual(t.projects.map((g) => g.project.name), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(t.projects[0].sessions.map((v) => v.record.sessionId), ['a2', 'a1']);
  assert.equal(t.projects[0].top?.record.sessionId, 'a2');
  assert.deepEqual(t.projects[1].sessions, []);
  assert.equal(t.projects[1].top, null);
  assert.deepEqual(t.projects.map((g) => g.open), [false, false, true]);
  assert.deepEqual(t.other.map((g) => g.name), ['scratch']);
});

test('projectPickOrder: urgent first by urgency, then the catalog order', () => {
  const ps = sorted(proj('a', ['C:\\a']), proj('b', ['C:\\b']), proj('c', ['C:\\c']), proj('d', ['C:\\d']));
  const views = [
    view(rec('1', 'C:\\b', {}, 'working')),
    view(rec('2', 'C:\\c', {}, 'error')),
    view(rec('3', 'C:\\d', {}, 'needs_answer')),
  ];
  const order = projectPickOrder(buildCatalogTree(views, ps, noRegistry).projects).map((g) => g.project.name);
  assert.deepEqual(order, ['d', 'c', 'a', 'b']);
});

// --- Navigation ---

test('chooseTarget: live registry > catalog > projectDir', () => {
  const r = rec('1', 'C:\\code\\alpha');
  const entry: RegistryEntry = { windowId: 'w', pid: 1, workspaceFile: 'C:\\ws\\win.code-workspace', folders: [] };
  assert.deepEqual(chooseTarget(r, entry, true, 'C:\\ws\\alpha.code-workspace'), { path: entry.workspaceFile, source: 'registry' });
  assert.deepEqual(chooseTarget(r, entry, false, 'C:\\ws\\alpha.code-workspace'), {
    path: 'C:\\ws\\alpha.code-workspace',
    source: 'catalog',
  });
  assert.deepEqual(chooseTarget(r, null, false, null), { path: 'C:\\code\\alpha', source: 'projectDir' });
});

// --- Setting and folder reading ---

test('expandFolderSetting: ~, case-insensitive %VAR%, empty', () => {
  const env = { UserProfile: 'C:\\Users\\me', OTHER: 'x' };
  assert.equal(expandFolderSetting('', env, 'C:\\home'), null);
  assert.equal(expandFolderSetting('   ', env, 'C:\\home'), null);
  assert.equal(expandFolderSetting('~\\ws', env, 'C:\\home'), 'C:\\home\\ws');
  assert.equal(expandFolderSetting('%USERPROFILE%\\ws\\', env, 'C:\\home'), 'C:\\Users\\me\\ws');
  assert.equal(expandFolderSetting('C:\\%NOPE%\\ws', env, 'C:\\home'), 'C:\\%NOPE%\\ws');
});

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cm-catalog-'));
}

test('readCatalog: only first-level *.code-workspace files, sorted; missing folder → null', async () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'Zeta.code-workspace'), '{ "folders": [ { "path": "z" }, ], }');
    fs.writeFileSync(path.join(dir, 'alpha.code-workspace'), '{ broken');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'nested.code-workspace'), '{}');
    const ps = await readCatalog(dir);
    assert.deepEqual(ps?.map((p) => p.name), ['alpha', 'Zeta']);
    assert.ok(ps![0].error);
    assert.deepEqual(ps![1].folders, [path.win32.join(dir, 'z')]);
    assert.equal(await readCatalog(path.join(dir, 'missing')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CatalogStore: off/missing/empty/ok states and reload when a workspace appears', async () => {
  const dir = tmpDir();
  const windows = path.join(dir, 'windows');
  const statuses: string[] = [];
  const store = new CatalogStore({
    windowsDir: windows,
    pollIntervalMs: () => 2000,
    onStatus: (s) => statuses.push(s),
    debounceMs: 10,
    tickMs: 60_000,
  });
  try {
    await store.start(null);
    assert.equal(store.status, 'off');
    await store.setFolder(path.join(dir, 'nope'));
    assert.equal(store.status, 'missing');
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    await store.setFolder(ws);
    assert.equal(store.status, 'empty');
    assert.equal(store.active, false);

    const changed = new Promise<void>((resolve) => {
      const sub = store.onDidChange(() => {
        sub.dispose();
        resolve();
      });
    });
    fs.writeFileSync(path.join(ws, 'proj.code-workspace'), JSON.stringify({ folders: [{ path: 'C:\\code\\proj' }] }));
    fs.writeFileSync(path.join(windows, 'w1.json'), JSON.stringify({ pid: 1, workspaceFile: path.join(ws, 'proj.code-workspace'), folders: [] }));
    await changed;
    await store.reload(); // in case the watcher reported only one of the two files
    assert.equal(store.status, 'ok');
    assert.deepEqual(store.projects.map((p) => p.name), ['proj']);
    assert.equal(store.registry.get('w1')?.pid, 1);
    assert.equal(store.projectFor(rec('s', 'C:\\code\\proj\\x'))?.name, 'proj');
    assert.deepEqual(statuses, ['off', 'missing', 'empty', 'ok']);
  } finally {
    store.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- windowTreeTarget (D51) -------------------------------------------------------------

test('windowTreeTarget: workspace file of the catalog selects its project', () => {
  const a = proj('alpha', ['C:/src/alpha']);
  const b = proj('beta', ['C:/src/beta']);
  const t = windowTreeTarget({ workspaceFile: b.file.toUpperCase(), folders: ['C:/src/alpha'] }, [a, b], [], () => false);
  assert.deepEqual(t, { kind: 'project', key: b.key });
});

test('windowTreeTarget: a folder window falls back to the catalog project containing it', () => {
  const a = proj('alpha', ['C:/src/alpha']);
  const t = windowTreeTarget({ workspaceFile: null, folders: ['C:/src/alpha/pkg'] }, [a], [], () => false);
  assert.deepEqual(t, { kind: 'project', key: a.key });
});

test('windowTreeTarget: outside the catalog, the group with a session of this window', () => {
  const mine = rec('s1', 'C:/tmp/two', { host: { termProgram: null, windowId: 'w1', claudePid: null, claudeStartedAt: null, parentPid: null } });
  const groups = groupByProject([view(rec('s0', 'C:/tmp/one')), view(mine)]);
  const t = windowTreeTarget({ workspaceFile: null, folders: ['C:/tmp/one'] }, [], groups, (r) => r.host.windowId === 'w1');
  assert.deepEqual(t, { kind: 'group', key: normalizePath('C:/tmp/two') });
});

test('windowTreeTarget: otherwise the group whose folder is inside a window folder', () => {
  const groups = groupByProject([view(rec('s0', 'C:/tmp/one/sub')), view(rec('s1', null))]);
  const t = windowTreeTarget({ workspaceFile: null, folders: ['C:/tmp/one'] }, [], groups, () => false);
  assert.deepEqual(t, { kind: 'group', key: normalizePath('C:/tmp/one/sub') });
});

test('windowTreeTarget: null when the tree shows nothing of the window', () => {
  const groups = groupByProject([view(rec('s0', 'C:/elsewhere'))]);
  assert.equal(windowTreeTarget({ workspaceFile: null, folders: ['C:/tmp/one'] }, [], groups, () => false), null);
  assert.equal(windowTreeTarget({ workspaceFile: null, folders: [] }, [], [], () => false), null);
});
