import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ar17Controller } from '../src/controller.js';
import { makeTempDir, fileExists } from '../src/util/fsutil.js';
import { sha256File } from '../src/util/hash.js';

const roots = [];

function controller() {
  const root = makeTempDir('ar17-rec-int-');
  roots.push(root);
  const c = new Ar17Controller(root);
  c.initProject({ name: 'Recovery', kind: 'cli' });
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

function createAndStart(wpm) {
  wpm.create({ id: 'wp-0001', title: 'T', objective: 'O', deps: [], defOfDone: ['independent_tests_pass'] });
  wpm.makeReady('wp-0001');
  wpm.assign('wp-0001');
  wpm.start('wp-0001');
  wpm.complete('wp-0001');
  wpm.testsStarted('wp-0001');
}

function reportFor({ wpId, instructionId, claim, filesWritten = [], summary = 'ok', status = 'done' }) {
  return JSON.stringify({
    contractVersion: '1.0',
    instructionId,
    wpId,
    status,
    claim,
    selfReportedTests: [],
    filesWritten,
    summary,
    riskNotes: '',
  });
}

function fenced(json) {
  return `\`\`\`json\n${json}\n\`\`\``;
}

function mkExec(stdout) {
  return { stdout, stderr: '', exitCode: 0, timedOut: false, durationMs: 1 };
}

function fixExecutor(root) {
  return {
    name: 'integration-fixer',
    async run(instruction) {
      const phase = instruction.scope && instruction.scope.recoveryPhase;
      if (phase === 'diagnosis') {
        return mkExec(fenced(reportFor({ wpId: 'wp-0001', instructionId: instruction.instructionId, claim: 'diag ok' })));
      }
      if (phase === 'fix') {
        writeFileSync(join(root, 'ok.txt'), 'FIXED', 'utf8');
        const sha = sha256File(join(root, 'ok.txt'));
        return mkExec(
          fenced(
            reportFor({
              wpId: 'wp-0001',
              instructionId: instruction.instructionId,
              claim: 'fix applied',
              filesWritten: [{ path: 'ok.txt', sha256: sha }],
            })
          )
        );
      }
      return mkExec(fenced(reportFor({ wpId: 'wp-0001', instructionId: instruction.instructionId, claim: 'nope', status: 'error' })));
    },
  };
}

function passRetest(root) {
  writeFileSync(
    join(root, 'retest.cjs'),
    "const fs=require('node:fs'); if(fs.existsSync('ok.txt') && fs.readFileSync('ok.txt','utf8').trim().length>0){process.exit(0);} process.exit(7);",
    'utf8'
  );
  return { command: process.execPath, args: ['retest.cjs'], cwd: root, timeoutMs: 5000 };
}

function failRetest(root) {
  writeFileSync(join(root, 'retest-fail.cjs'), 'process.exit(9);', 'utf8');
  return { command: process.execPath, args: ['retest-fail.cjs'], cwd: root, timeoutMs: 5000 };
}

function fileVerification() {
  return [
    { verificationId: 'int-v-exists', type: 'FILE_EXISTS', path: 'ok.txt' },
    { verificationId: 'int-v-nonempty', type: 'FILE_NOT_EMPTY', path: 'ok.txt' },
  ];
}

describe('recovery controller integration through Ar17Controller', () => {
  const nodePath = process.execPath;

  test('a failed work package recovers end-to-end and is left in VERIFYING', async () => {
    const { root, c } = controller();
    createAndStart(c.wpm);
    const tr = await c.runControlledTest('wp-0001', {
      testId: 'pipe-fail',
      command: nodePath,
      args: ['-e', 'process.exit(1);'],
      cwd: root,
      timeoutMs: 5000,
    });
    assert.equal(tr.state, 'FAILED');
    assert.equal(c.wpm.get('wp-0001').state, 'FAILED');

    const d = await c.recoverWorkPackage('wp-0001', {
      executor: fixExecutor(root),
      retest: passRetest(root),
      verification: fileVerification(),
    });
    assert.equal(d.status, 'RECOVERED');
    assert.equal(d.finalState, 'VERIFYING');
    assert.equal(d.wpState, 'VERIFYING');
    assert.equal(c.wpm.get('wp-0001').state, 'VERIFYING');
    assert.equal(d.retest.status, 'PASSED');
    assert.equal(fileExists(join(root, 'ok.txt')), true);

    const phases = c.cm.store.recent().filter((e) => e.type === 'recovery_phase').map((e) => e.data.phase);
    assert.equal(phases[0], 'FAILURE_DETECTED');
    for (const expected of ['DIAGNOSING', 'FIX_REQUESTED', 'FIX_CLAIMED', 'RETESTING', 'VERIFYING', 'RECOVERED']) {
      assert.equal(phases.includes(expected), true, expected);
    }
  });

  test('recovery writes independent evidence but never auto-passes the work package', async () => {
    const { root, c } = controller();
    createAndStart(c.wpm);
    await c.runControlledTest('wp-0001', {
      testId: 'pipe-fail-2',
      command: nodePath,
      args: ['-e', 'process.exit(1);'],
      cwd: root,
      timeoutMs: 5000,
    });
    const d = await c.recoverWorkPackage('wp-0001', {
      executor: fixExecutor(root),
      retest: passRetest(root),
      verification: fileVerification(),
    });
    assert.equal(d.status, 'RECOVERED');
    const evidence = c.collector.list();
    assert.equal(
      evidence.some((e) => e.type === 'INDEPENDENT_EVIDENCE' && e.capabilityConfirmed === true && e.body.verdict === 'pass'),
      true
    );
    const transitions = c.cm.store.recent().filter((e) => e.type === 'wp_transition');
    assert.equal(transitions.some((t) => t.data.to === 'PASSED'), false);
    assert.equal(c.wpm.get('wp-0001').state, 'VERIFYING');
  });

  test('recovery of a work package that is not FAILED is rejected', async () => {
    const { root, c } = controller();
    createAndStart(c.wpm);
    const d = await c.recoverWorkPackage('wp-0001', {
      executor: fixExecutor(root),
      retest: passRetest(root),
      verification: fileVerification(),
    });
    assert.equal(d.status, 'REJECTED');
    assert.match(d.reason, /TESTING/);
    assert.equal(c.wpm.get('wp-0001').state, 'TESTING');
  });

  test('exhausted recovery keeps the work package FAILED and never reaches PASSED', async () => {
    const { root, c } = controller();
    createAndStart(c.wpm);
    await c.runControlledTest('wp-0001', {
      testId: 'pipe-fail-3',
      command: nodePath,
      args: ['-e', 'process.exit(1);'],
      cwd: root,
      timeoutMs: 5000,
    });
    const d = await c.recoverWorkPackage('wp-0001', {
      executor: fixExecutor(root),
      retest: failRetest(root),
      verification: fileVerification(),
      maxAttempts: 2,
    });
    assert.equal(d.status, 'FAILED');
    assert.equal(d.finalState, 'EXHAUSTED');
    assert.equal(d.attempts, 2);
    assert.equal(d.wpState, 'FAILED');
    assert.equal(c.wpm.get('wp-0001').state, 'FAILED');
    const transitions = c.cm.store.recent().filter((e) => e.type === 'wp_transition');
    assert.equal(transitions.some((t) => t.data.to === 'PASSED'), false);
  });

  test('recovery is recorded as durable, typed evidence in the evidence ledger', async () => {
    const { root, c } = controller();
    createAndStart(c.wpm);
    await c.runControlledTest('wp-0001', {
      testId: 'pipe-fail-4',
      command: nodePath,
      args: ['-e', 'process.exit(1);'],
      cwd: root,
      timeoutMs: 5000,
    });
    await c.recoverWorkPackage('wp-0001', {
      executor: fixExecutor(root),
      retest: passRetest(root),
      verification: fileVerification(),
    });
    const types = c.collector.list().map((e) => e.type);
    for (const t of ['RECOVERY_EVIDENCE', 'WORKER_CLAIM', 'TEST_RESULT', 'VERIFICATION_RESULT', 'INDEPENDENT_EVIDENCE']) {
      assert.equal(types.includes(t), true, t);
    }
  });

  test('a failed retest writes FAILURE_EVIDENCE into the ledger', async () => {
    const { root, c } = controller();
    createAndStart(c.wpm);
    await c.runControlledTest('wp-0001', {
      testId: 'pipe-fail-5',
      command: nodePath,
      args: ['-e', 'process.exit(1);'],
      cwd: root,
      timeoutMs: 5000,
    });
    const d = await c.recoverWorkPackage('wp-0001', {
      executor: fixExecutor(root),
      retest: failRetest(root),
      verification: fileVerification(),
      maxAttempts: 1,
    });
    assert.equal(d.status, 'FAILED');
    assert.equal(d.finalState, 'EXHAUSTED');
    const failures = c.collector.list().filter((e) => e.type === 'FAILURE_EVIDENCE');
    assert.equal(failures.length, 1);
    assert.equal(typeof failures[0].body.reason, 'string');
  });
});