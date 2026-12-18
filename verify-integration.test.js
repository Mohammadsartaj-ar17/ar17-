import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ar17Controller } from '../src/controller.js';
import { makeTempDir } from '../src/util/fsutil.js';

const roots = [];

function controller() {
  const root = makeTempDir('ar17-pipe-');
  roots.push(root);
  const c = new Ar17Controller(root);
  c.initProject({ name: 'Pipe', kind: 'cli' });
  c.open();
  return { root, c };
}

function removeAfterSettle(p) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(p, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = err && err.code ? err.code : String(err);
      if (/ENOENT/.test(code)) return;
      if (!/(EPERM|EBUSY|ENOTEMPTY)/.test(code) || attempt === 9) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120 * (attempt + 1));
    }
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    removeAfterSettle(root);
  }
});

describe('controller narrow integration for tests and verification', () => {
  const nodePath = process.execPath;

  function driveToWorkerCompleted(wpm) {
    wpm.create({ id: 'wp-0001', title: 'T', objective: 'O', deps: [], defOfDone: ['independent_tests_pass'] });
    wpm.makeReady('wp-0001');
    wpm.assign('wp-0001');
    wpm.start('wp-0001');
    wpm.complete('wp-0001');
  }

  test('a completed work package reaches PASSED only through real tests and verification', async () => {
    const { root, c } = controller();
    driveToWorkerCompleted(c.wpm);
    assert.equal(c.wpm.get('wp-0001').state, 'WORKER_COMPLETED');

    writeFileSync(join(root, 'artifact.txt'), 'real content', 'utf8');

    const tr = await c.runControlledTest('wp-0001', {
      testId: 'pipe-test',
      command: nodePath,
      args: ['-e', 'process.stdout.write("PIPE_OK");'],
      cwd: root,
      timeoutMs: 5000,
    });
    assert.equal(tr.test.status, 'PASSED');
    assert.equal(tr.state, 'VERIFYING');

    const vr = c.verify('wp-0001', [
      { verificationId: 'v-file', type: 'FILE_EXISTS', path: 'artifact.txt' },
      { verificationId: 'v-nonempty', type: 'FILE_NOT_EMPTY', path: 'artifact.txt' },
    ]);
    assert.equal(vr.results.every((r) => r.status === 'PASSED'), true);
    assert.equal(vr.state, 'PASSED');

    const evidence = c.collector.list();
    assert.equal(evidence.some((e) => e.type === 'TEST_RESULT' && e.body.status === 'PASSED'), true);
    assert.equal(evidence.some((e) => e.type === 'VERIFICATION_RESULT'), true);
    assert.equal(
      evidence.some(
        (e) => e.type === 'INDEPENDENT_EVIDENCE' && e.capabilityConfirmed === true && e.body.verdict === 'pass'
      ),
      true
    );
  });

  test('a failing real test drives the package to FAILED and never to PASSED', async () => {
    const { root, c } = controller();
    driveToWorkerCompleted(c.wpm);
    const tr = await c.runControlledTest('wp-0001', {
      testId: 'pipe-fail',
      command: nodePath,
      args: ['-e', 'process.exit(1);'],
      cwd: root,
      timeoutMs: 5000,
    });
    assert.equal(tr.test.status, 'FAILED');
    assert.equal(tr.state, 'FAILED');
  });

  test('a timed-out real test is recorded and never reported as PASSED', async () => {
    const { root, c } = controller();
    driveToWorkerCompleted(c.wpm);
    const tr = await c.runControlledTest('wp-0001', {
      testId: 'pipe-timeout',
      command: nodePath,
      args: ['-e', 'setTimeout(() => {}, 60000);'],
      cwd: root,
      timeoutMs: 250,
    });
    assert.equal(tr.test.status, 'TIMED_OUT');
    assert.equal(tr.test.timedOut, true);
    assert.equal(tr.state, 'FAILED');
  });

  test('worker completion alone never transitions to TESTING or PASSED', async () => {
    const { c } = controller();
    driveToWorkerCompleted(c.wpm);
    assert.equal(c.wpm.get('wp-0001').state, 'WORKER_COMPLETED');
    assert.throws(
      () => c.verify('wp-0001', [{ verificationId: 'a', type: 'FILE_EXISTS', path: 'x.txt' }]),
      /cannot verify/
    );
  });

  test('verify refuses to pass with an empty verification request list', async () => {
    const { root, c } = controller();
    driveToWorkerCompleted(c.wpm);
    await c.runControlledTest('wp-0001', {
      testId: 'pipe-empty',
      command: nodePath,
      args: ['-e', 'process.exit(0);'],
      cwd: root,
      timeoutMs: 5000,
    });
    assert.throws(() => c.verify('wp-0001', []), /at least one verification request/);
  });

  test('an out-of-workspace path in a verification request is rejected by the engine', async () => {
    const { root, c } = controller();
    driveToWorkerCompleted(c.wpm);
    const outside = makeTempDir('ar17-pipe-out-');
    roots.push(outside);
    await c.runControlledTest('wp-0001', {
      testId: 'pipe-bounds',
      command: nodePath,
      args: ['-e', 'process.exit(0);'],
      cwd: root,
      timeoutMs: 5000,
    });
    const vr = c.verify('wp-0001', [
      { verificationId: 'v-esc', type: 'FILE_EXISTS', path: outside },
    ]);
    assert.equal(vr.results[0].status, 'UNVERIFIABLE');
    assert.equal(vr.state, 'BLOCKED');
  });

  test('verification results are recorded as durable AR17 evidence', async () => {
    const { root, c } = controller();
    driveToWorkerCompleted(c.wpm);
    writeFileSync(join(root, 'a.txt'), 'data', 'utf8');
    await c.runControlledTest('wp-0001', {
      testId: 'pipe-ev',
      command: nodePath,
      args: ['-e', 'process.exit(0);'],
      cwd: root,
      timeoutMs: 5000,
    });
    c.verify('wp-0001', [{ verificationId: 'v-ev', type: 'FILE_EXISTS', path: 'a.txt' }]);
    const records = c.collector.list().filter((e) => e.type === 'VERIFICATION_RESULT');
    assert.equal(records.length, 1);
    assert.equal(records[0].provenance, 'ar17:verification-engine');
    assert.equal(records[0].body.status, 'PASSED');
  });
});