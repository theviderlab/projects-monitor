import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { evaluateSelfTest, runSelfTest, SelfTestRun, selfTestEnv, selfTestEvent } from '../../src/core/selfTest';

const BASE: SelfTestRun = { timedOut: false, exitCode: 0, stderr: '', sessionState: null, log: '', ms: 120 };
const run = (over: Partial<SelfTestRun>): SelfTestRun => ({ ...BASE, ...over });

test('selfTestEvent: a UserPromptSubmit without prompt text', () => {
  const e = JSON.parse(selfTestEvent('selftest-abc', 'C:\\tmp\\x'));
  assert.deepEqual(e, { session_id: 'selftest-abc', hook_event_name: 'UserPromptSubmit', cwd: 'C:\\tmp\\x', permission_mode: 'default' });
  assert.equal('prompt' in e, false);
});

test('selfTestEnv: drops Claude/monitor variables, sets the temporary root and the debug log', () => {
  const env = selfTestEnv(
    { PATH: 'p', USERPROFILE: 'u', CLAUDE_PID: '1', CLAUDE_PROJECT_DIR: 'd', PROJECTS_MONITOR_WINDOW: 'w', PROJECTS_MONITOR_ROOT: 'real', TERM_PROGRAM: 'vscode' },
    'C:\\tmp\\root',
  );
  assert.deepEqual(env, { PATH: 'p', USERPROFILE: 'u', PROJECTS_MONITOR_ROOT: 'C:\\tmp\\root', PROJECTS_MONITOR_DEBUG: '1' });
});

test('evaluateSelfTest: classifies each failure', () => {
  assert.deepEqual(evaluateSelfTest(run({ sessionState: 'working' })), { ok: true, ms: 120 });
  assert.equal(evaluateSelfTest(run({ spawnError: 'spawn powershell.exe ENOENT' })).ok, false);
  const reason = (r: SelfTestRun) => {
    const e = evaluateSelfTest(r);
    return e.ok ? 'ok' : e.reason;
  };
  assert.equal(reason(run({ spawnError: 'spawn powershell.exe ENOENT', exitCode: null })), 'no-powershell');
  const policy =
    'File C:\\Users\\x\\reporter.ps1 cannot be loaded because running scripts is disabled on this system. ' +
    'For more information, see about_Execution_Policies at https:/go.microsoft.com/fwlink/?LinkID=135170.\r\n' +
    '    + CategoryInfo          : SecurityError: (:) [], PSSecurityException';
  assert.equal(reason(run({ exitCode: 1, stderr: policy })), 'execution-policy');
  assert.equal(reason(run({ exitCode: 1, stderr: 'File reporter.ps1 cannot be loaded. The file is not digitally signed.' })), 'execution-policy');
  assert.equal(reason(run({ exitCode: 1, stderr: 'This script contains malicious content and has been blocked by your antivirus software.' })), 'antivirus');
  assert.equal(reason(run({ timedOut: true, exitCode: null })), 'timeout');
  assert.equal(reason(run({ log: '2026-11-28T10:00:00.0000000Z [42] error: PSInvalidOperationException at line 300\n' })), 'reporter-error');
  assert.equal(reason(run({ exitCode: 3 })), 'exit-code');
  assert.equal(reason(run({})), 'no-session');
  assert.equal(reason(run({ sessionState: 'idle' })), 'no-session');
});

test('evaluateSelfTest: the detail is short and readable', () => {
  const r = evaluateSelfTest(run({ log: '2026-11-28T10:00:00.0000000Z [42] error: IOException at line 12\n' }));
  assert.deepEqual(r, { ok: false, reason: 'reporter-error', detail: 'error: IOException at line 12' });
  const e = evaluateSelfTest(run({ exitCode: 1, stderr: 'a\r\n\r\nb\r\nc\r\nd\r\ne' }));
  assert.deepEqual(e, { ok: false, reason: 'exit-code', detail: 'exit code 1: a b c' });
});

test('runSelfTest: real powershell.exe, with the real reporter and with broken ones (D61)', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows only');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-selftest-')), 'José Pérez', '.claude', 'projects-monitor');
  fs.mkdirSync(dir, { recursive: true });
  const real = path.join(dir, 'reporter.ps1');
  fs.copyFileSync(path.join(__dirname, '..', '..', '..', 'scripts', 'reporter.ps1'), real);
  const silent = path.join(dir, 'silent.ps1');
  fs.writeFileSync(silent, 'exit 0\r\n');
  const failing = path.join(dir, 'failing.ps1');
  fs.writeFileSync(failing, 'exit 3\r\n');
  const tmpDir = path.join(dir, 'tmp');
  fs.mkdirSync(tmpDir);
  try {
    const [ok, none, code, missing, noPs] = await Promise.all([
      runSelfTest(real, { tmpDir }),
      runSelfTest(silent, { tmpDir }),
      runSelfTest(failing, { tmpDir }),
      runSelfTest(path.join(dir, 'missing.ps1'), { tmpDir }),
      runSelfTest(real, { tmpDir, command: 'C:\\does-not-exist\\powershell.exe' }),
    ]);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.deepEqual(none.ok ? 'ok' : none.reason, 'no-session');
    assert.deepEqual(code.ok ? 'ok' : code.reason, 'exit-code');
    assert.equal(missing.ok, false);
    assert.deepEqual(noPs.ok ? 'ok' : noPs.reason, 'no-powershell');
    assert.deepEqual(fs.readdirSync(tmpDir), [], 'temporary roots are removed');
  } finally {
    fs.rmSync(path.dirname(path.dirname(path.dirname(dir))), { recursive: true, force: true });
  }
});
