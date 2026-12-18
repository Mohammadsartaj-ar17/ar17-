import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CheckpointManager } from '../src/state/checkpoint-manager.js';
import { EvidenceCollector } from '../src/evidence/evidence-collector.js';
import { WorkPackageManager } from '../src/wpm/work-package-manager.js';
import { projectFilesHash } from '../src/util/hash.js';
import { makeTempDir, fileExists } from '../src/util/fsutil.js';
import { sha256File } from '../src/util/hash.js';
import { runTest } from '../src/exec/controlled-test-runner.js';
import { validateInstruction } from '../src/worker/worker-interface.js';
import {
  RECOVERY_STATES,
  RECOVERY_STATUSES,
  DEFAULT_MAX_ATTEMPTS,
  validateRecoveryRequest,
  RecoveryController,
} from '../src/recovery/recovery-controller.js';

const roots = [];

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

function fakeExecutor({ root, wpId, onRun } = {}) {
  const calls = [];
  return {
    name: 'fake-recovery-worker',
    calls,
    async run(instruction) {
      calls.push(instruction);
      if (typeof onRun === 'function') {
        const custom = await onRun(instruction);
        if (custom) return custom;
      }
      const phase = instruction.scope && instruction.scope.recoveryPhase;
      if (phase === 'diagnosis') {
        return mkExec(
          fenced(reportFor({ wpId, instructionId: instruction.instructionId, claim: 'diagnosed the failure' }))
        );
      }
      if (phase === 'fix') {
        writeFileSync(join(root, 'ok.txt'), 'FIXED_BY_WORKER', 'utf8');
        const sha = sha256File(join(root, 'ok.txt'));
        return mkExec(
          fenced(
            reportFor({
              wpId,
              instructionId: instruction.instructionId,
              claim: 'applied fix creating ok.txt',
              filesWritten: [{ path: 'ok.txt', sha256: sha }],
            })
          )
        );
      }
      return mkExec(
        fenced(reportFor({ wpId, instructionId: instruction.instructionId, claim: 'unknown phase', status: 'error' }))
      );
    },
  };
}

function harness({ failed = true } = {}) {
  const root = makeTempDir('ar17-rec-');
  roots.push(root);
  const cm = new CheckpointManager(root);
  cm.init();
  const collector = new EvidenceCollector({
    evidenceDir: cm.evidenceDir,
    onEvent: (type, data) => cm.appendEvent(type, data),
    projectHashFn: () => projectFilesHash(root, ['.']),
  });
  cm.setEvidenceProvider(() => collector.list());
  const wpm = new WorkPackageManager(cm);
  wpm.create({ id: 'wp-0001', title: 'T', objective: 'O', deps: [], defOfDone: ['independent_tests_pass'] });
  wpm.makeReady('wp-0001');
  wpm.assign('wp-0001');
  wpm.start('wp-0001');
  if (failed) {
    wpm.complete('wp-0001');
    wpm.testsStarted('wp-0001');
    wpm.testsFail('wp-0001', { failureId: 'ev000001' });
  }
  return { root, cm, collector, wpm };
}

function passRetest(root) {
  writeFileSync(
    join(root, 'check-ok.cjs'),
    "const fs=require('node:fs'); if(fs.existsSync('ok.txt') && fs.readFileSync('ok.txt','utf8').trim().length>0){process.exit(0);} process.exit(7);",
    'utf8'
  );
  return { command: process.execPath, args: ['check-ok.cjs'], cwd: root, timeoutMs: 5000 };
}

function alwaysFailRetest(root) {
  writeFileSync(join(root, 'always-fail.cjs'), 'process.exit(9);', 'utf8');
  return { command: process.execPath, args: ['always-fail.cjs'], cwd: root, timeoutMs: 5000 };
}

function badCommandRetest(root) {
  return { command: 'no-such-command-ar17-xyz-9000', args: [], cwd: root, timeoutMs: 2000 };
}

function fileVerification(paths = ['ok.txt']) {
  return paths.map((p, i) => [
    { verificationId: `rec-v-${i}-exists`, type: 'FILE_EXISTS', path: p },
    { verificationId: `rec-v-${i}-nonempty`, type: 'FILE_NOT_EMPTY', path: p },
  ]).flat();
}

function coreArgs(h, { executor, retest, verification, failure, maxAttempts, onPhase } = {}) {
  return {
    wpManager: h.wpm,
    collector: h.collector,
    workspaceRoot: h.root,
    executor,
    retest: retest || passRetest(h.root),
    verification: verification !== undefined ? verification : fileVerification(),
    failure,
    maxAttempts,
    onPhase,
  };
}

function evidenceOf(h, type) {
  return h.collector.list().filter((e) => e.type === type);
}

describe('recovery controller A–P slice', () => {
  test('A: failure detection moves a FAILED work package into diagnosis', async () => {
    const h = harness();
    const phases = [];
    const rc = new RecoveryController({
      ...coreArgs(h, { executor: fakeExecutor({ root: h.root, wpId: 'wp-0001' }), onPhase: (p) => phases.push(p) }),
    });
    const d = await rc.recover('wp-0001');
    assert.equal(phases[0], 'FAILURE_DETECTED');
    assert.equal(phases.includes('DIAGNOSING'), true);
    assert.equal(rc.state, 'RECOVERED');
    assert.equal(d.status, 'RECOVERED');
  });

  test('B: a diagnosis produces worker evidence before any fix is attempted', async () => {
    const h = harness();
    const ex = fakeExecutor({ root: h.root, wpId: 'wp-0001' });
    const rc = new RecoveryController(coreArgs(h, { executor: ex }));
    const d = await rc.recover('wp-0001');
    assert.equal(d.status, 'RECOVERED');
    const claims = evidenceOf(h, 'WORKER_CLAIM');
    assert.equal(claims.length, 2);
    assert.equal(claims.some((c) => c.body.claim.includes('diagnos')), true);
    const diag = evidenceOf(h, 'RECOVERY_EVIDENCE').find((e) => e.body.decision === 'diagnosis_complete');
    assert.ok(diag);
    assert.equal(diag.body.claim && 'x', undefined);
    assert.equal(typeof diag.body.detail.claimId, 'string');
  });

  test('C: the fix is applied only through the worker executor contract', async () => {
    const h = harness();
    const ex = fakeExecutor({ root: h.root, wpId: 'wp-0001' });
    const rc = new RecoveryController(coreArgs(h, { executor: ex }));
    const d = await rc.recover('wp-0001');
    assert.equal(d.status, 'RECOVERED');
    const fixInstrs = ex.calls.filter((i) => i.scope && i.scope.recoveryPhase === 'fix');
    assert.equal(fixInstrs.length, 1);
    assert.equal(validateInstruction(fixInstrs[0]).length, 0);
    assert.match(fixInstrs[0].objective, /\[fix\]/);
    const fixClaim = evidenceOf(h, 'RECOVERY_EVIDENCE').find((e) => e.body.decision === 'fix_claimed');
    assert.ok(fixClaim);
    assert.equal(fixClaim.body.detail.reconcile.ok, true);
  });

  test('D: a bare claim without a real fix can never pass', async () => {
    const h = harness();
    const ex = fakeExecutor({
      root: h.root,
      wpId: 'wp-0001',
      onRun: async (instruction) => {
        if (instruction.scope && instruction.scope.recoveryPhase === 'fix') {
          return mkExec(
            fenced(reportFor({ wpId: 'wp-0001', instructionId: instruction.instructionId, claim: 'fixed (claimed only)' }))
          );
        }
        return null;
      },
    });
    const rc = new RecoveryController(coreArgs(h, { executor: ex, maxAttempts: 1 }));
    const d = await rc.recover('wp-0001');
    assert.equal(d.status, 'FAILED');
    assert.equal(d.finalState, 'EXHAUSTED');
    assert.equal(d.wpState, 'FAILED');
    assert.equal(evidenceOf(h, 'INDEPENDENT_EVIDENCE').length, 0);
    const store = h.cm.store.recent();
    assert.equal(store.some((e) => e.type === 'wp_transition' && e.data.to === 'PASSED'), false);
  });

  test('E: retest + verification yields RECOVERED and leaves the work package in VERIFYING', async () => {
    const h = harness();
    const rc = new RecoveryController(
      coreArgs(h, { executor: fakeExecutor({ root: h.root, wpId: 'wp-0001' }) })
    );
    const d = await rc.recover('wp-0001');
    assert.equal(d.status, 'RECOVERED');
    assert.equal(d.finalState, 'VERIFYING');
    assert.equal(d.wpState, 'VERIFYING');
    assert.equal(d.attempts, 1);
    assert.equal(d.retest.status, 'PASSED');
    assert.equal(d.verification.every((v) => v.status === 'PASSED'), true);
    const independent = evidenceOf(h, 'INDEPENDENT_EVIDENCE');
    assert.equal(independent.length, 1);
    assert.equal(independent[0].capabilityConfirmed, true);
    assert.equal(independent[0].body.verdict, 'pass');
    assert.equal(d.verificationEvidenceIds.length, 2);
  });

  test('F: a failed retest permits a later recovery cycle', async () => {
    const h = harness();
    let fixes = 0;
    const ex = fakeExecutor({
      root: h.root,
      wpId: 'wp-0001',
      onRun: async (instruction) => {
        if (instruction.scope && instruction.scope.recoveryPhase === 'fix') {
          fixes += 1;
          if (fixes >= 2) {
            writeFileSync(join(h.root, 'ok.txt'), 'FIXED', 'utf8');
            const sha = sha256File(join(h.root, 'ok.txt'));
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
          return mkExec(
            fenced(reportFor({ wpId: 'wp-0001', instructionId: instruction.instructionId, claim: 'fix pending' }))
          );
        }
        return null;
      },
    });
    const rc = new RecoveryController(coreArgs(h, { executor: ex }));
    const d = await rc.recover('wp-0001');
    assert.equal(d.status, 'RECOVERED');
    assert.equal(d.attempts, 2);
    const decisions = evidenceOf(h, 'RECOVERY_EVIDENCE').map((e) => e.body.decision);
    assert.equal(decisions.includes('retest_failed'), true);
    assert.equal(decisions.includes('retest_passed'), true);
  });

  test('G: a failed verification permits a later recovery cycle', async () => {
    const h = harness();
    let fixes = 0;
    const ex = fakeExecutor({
      root: h.root,
      wpId: 'wp-0001',
      onRun: async (instruction) => {
        if (instruction.scope && instruction.scope.recoveryPhase === 'fix') {
          fixes += 1;
          const written = ['ok.txt'];
          if (fixes >= 2) written.push('guard.txt');
          for (const f of written) writeFileSync(join(h.root, f), 'data', 'utf8');
          const files = written.map((f) => ({ path: f, sha256: sha256File(join(h.root, f)) }));
          return mkExec(
            fenced(
              reportFor({
                wpId: 'wp-0001',
                instructionId: instruction.instructionId,
                claim: 'fix applied',
                filesWritten: files,
              })
            )
          );
        }
        return null;
      },
    });
    const rc = new RecoveryController(
      coreArgs(h, { executor: ex, verification: fileVerification(['ok.txt', 'guard.txt']) })
    );
    const d = await rc.recover('wp-0001');
    assert.equal(d.status, 'RECOVERED');
    assert.equal(d.attempts, 2);
    const decisions = evidenceOf(h, 'RECOVERY_EVIDENCE').map((e) => e.body.decision);
    assert.equal(decisions.includes('verification_failed'), true);
    assert.equal(decisions.includes('verification_passed'), true);
  });

  test('H: an unverifiable retest blocks recovery', async () => {
    const h = harness();
    const rc = new RecoveryController(
      coreArgs(h, {
        executor: fakeExecutor({ root: h.root, wpId: 'wp-0001' }),
        retest: badCommandRetest(h.root),
      })
    );
    const d = await rc.recover('wp-0001');
    assert.equal(d.status, 'BLOCKED');
    assert.equal(d.finalState, 'BLOCKED');
    assert.equal(d.wpState, 'BLOCKED');
    const decisions = evidenceOf(h, 'RECOVERY_EVIDENCE').map((e) => e.body.decision);
    assert.equal(decisions.includes('retest_unverifiable'), true);
  });

  test('I: exhaustion within maxAttempts returns FAILED/EXHAUSTED and keeps the package FAILED', async () => {
    const h = harness();
    const rc = new RecoveryController(
      coreArgs(h, { executor: fakeExecutor({ root: h.root, wpId: 'wp-0001' }), retest: alwaysFailRetest(h.root), maxAttempts: 2 })
    );
    const d = await rc.recover('wp-0001');
    assert.equal(d.status, 'FAILED');
    assert.equal(d.finalState, 'EXHAUSTED');
    assert.equal(d.wpState, 'FAILED');
    assert.equal(d.attempts, 2);
    const decisions = evidenceOf(h, 'RECOVERY_EVIDENCE').map((e) => e.body.decision);
    assert.equal(decisions.filter((x) => x === 'retest_failed').length, 2);
    assert.equal(decisions.includes('exhausted'), true);
    assert.equal(h.wpm.get('wp-0001').attempt.count, 3);
  });

  test('J: per-attempt recovery history is preserved as durable evidence', async () => {
    const h = harness();
    const rc = new RecoveryController(
      coreArgs(h, { executor: fakeExecutor({ root: h.root, wpId: 'wp-0001' }), retest: alwaysFailRetest(h.root), maxAttempts: 2 })
    );
    const d = await rc.recover('wp-0001');
    const rec = evidenceOf(h, 'RECOVERY_EVIDENCE');
    assert.equal(rec.length, 7);
    assert.equal(new Set(rec.map((e) => e.id)).size, rec.length);
    const attempts = rec.map((e) => e.body.attempt);
    assert.deepEqual(attempts, [1, 1, 1, 2, 2, 2, 2]);
    assert.equal(d.evidenceIds.length, rec.length);
    assert.equal(evidenceOf(h, 'FAILURE_EVIDENCE').length, 2);
  });

  test('K: malformed recovery requests are rejected without changing the work package', async () => {
    const h = harness();
    const baseEx = fakeExecutor({ root: h.root, wpId: 'wp-0001' });

    const missingExecutor = new RecoveryController(
      coreArgs(h, { executor: undefined, verification: undefined })
    );
    const r1 = await missingExecutor.recover('wp-0001');
    assert.equal(r1.status, 'REJECTED');
    assert.match(r1.reason, /executor/);

    const emptyVerification = new RecoveryController(
      coreArgs(h, { executor: baseEx, verification: [] })
    );
    const r2 = await emptyVerification.recover('wp-0001');
    assert.equal(r2.status, 'REJECTED');
    assert.match(r2.reason, /verification/);

    const zeroAttempts = new RecoveryController(
      coreArgs(h, { executor: baseEx, maxAttempts: 0 })
    );
    const r3 = await zeroAttempts.recover('wp-0001');
    assert.equal(r3.status, 'REJECTED');
    assert.match(r3.reason, /maxAttempts/);

    const missingRetestCommand = new RecoveryController(
      coreArgs(h, { executor: baseEx, retest: { args: [], cwd: h.root, timeoutMs: 1000 } })
    );
    const r4 = await missingRetestCommand.recover('wp-0001');
    assert.equal(r4.status, 'REJECTED');

    const badWpId = new RecoveryController(coreArgs(h, { executor: baseEx }));
    const r5 = await badWpId.recover('wp-nope');
    assert.equal(r5.status, 'REJECTED');

    assert.equal(h.wpm.get('wp-0001').state, 'FAILED');
    assert.equal(evidenceOf(h, 'RECOVERY_EVIDENCE').length, 0);
  });

  test('L: missing failure context degrades to the recorded last failure id', async () => {
    const h = harness();
    const rc = new RecoveryController(
      coreArgs(h, { executor: fakeExecutor({ root: h.root, wpId: 'wp-0001' }) })
    );
    const d = await rc.recover('wp-0001');
    assert.equal(d.status, 'RECOVERED');
    assert.equal(d.failureId, 'ev000001');
  });

  test('M: diagnosis, fix, and retest run with documented recoverable worker instructions', async () => {
    const h = harness();
    const ex = fakeExecutor({ root: h.root, wpId: 'wp-0001' });
    const rc = new RecoveryController(coreArgs(h, { executor: ex }));
    const d = await rc.recover('wp-0001');
    assert.equal(d.status, 'RECOVERED');
    assert.equal(ex.calls.length, 2);
    for (const instruction of ex.calls) {
      assert.equal(validateInstruction(instruction).length, 0);
      assert.equal(instruction.wpId, 'wp-0001');
      assert.equal(instruction.contractVersion, '1.0');
      assert.match(instruction.objective, /\[(diagnosis|fix)\]/);
      assert.equal(typeof instruction.scope.recoveryPhase, 'string');
    }
    const phases = ex.calls.map((i) => i.scope.recoveryPhase);
    assert.deepEqual(phases, ['diagnosis', 'fix']);
  });

  test('N: recovery never auto-completes a work package to PASSED', async () => {
    const h = harness();
    const rc = new RecoveryController(
      coreArgs(h, { executor: fakeExecutor({ root: h.root, wpId: 'wp-0001' }) })
    );
    const d = await rc.recover('wp-0001');
    assert.equal(d.status, 'RECOVERED');
    assert.equal(d.wpState, 'VERIFYING');
    const transitions = h.cm.store.recent().filter((e) => e.type === 'wp_transition');
    assert.equal(transitions.some((t) => t.data.to === 'PASSED'), false);
    assert.equal(h.wpm.get('wp-0001').state, 'VERIFYING');
  });

  test('O: adversarial worker failures during diagnosis/fix never retest or pass', async () => {
    const cases = [
      {
        label: 'executor throws',
        ex: { name: 'throwing', async run() { throw new Error('boom'); } },
        expectWp: 'DIAGNOSING',
      },
      {
        label: 'report is not parseable JSON during fix',
        ex: {
          name: 'fix-not-json',
          async run(instruction) {
            if (instruction.scope && instruction.scope.recoveryPhase === 'fix') {
              return { stdout: 'this is not a worker report', stderr: '', exitCode: 0, timedOut: false, durationMs: 1 };
            }
            return mkExec(fenced(reportFor({ wpId: 'wp-0001', instructionId: instruction.instructionId, claim: 'diag' })));
          },
        },
        expectWp: 'FIXING',
      },
      {
        label: 'worker reports status error',
        ex: {
          name: 'report-error',
          async run(instruction) {
            return mkExec(
              fenced(reportFor({ wpId: 'wp-0001', instructionId: instruction.instructionId, claim: 'errored', status: 'error' }))
            );
          },
        },
        expectWp: 'DIAGNOSING',
      },
      {
        label: 'fix claims a file outside the workspace',
        ex: {
          name: 'out-of-scope',
          async run(instruction) {
            if (instruction.scope && instruction.scope.recoveryPhase === 'fix') {
              return mkExec(
                fenced(
                  reportFor({
                    wpId: 'wp-0001',
                    instructionId: instruction.instructionId,
                    claim: 'wrote outside',
                    filesWritten: [{ path: '../evil.txt', sha256: 'x'.repeat(64) }],
                  })
                )
              );
            }
            return mkExec(fenced(reportFor({ wpId: 'wp-0001', instructionId: instruction.instructionId, claim: 'diag' })));
          },
        },
        expectWp: 'FIXING',
      },
    ];
    for (const c of cases) {
      const h = harness();
      const rc = new RecoveryController(
        coreArgs(h, { executor: c.ex, failure: { type: 'FAILURE_EVIDENCE', body: { reason: c.label } } })
      );
      const d = await rc.recover('wp-0001');
      assert.equal(d.status, 'FAILED', c.label);
      assert.equal(d.wpState, c.expectWp, c.label);
      assert.equal(d.finalState, c.expectWp, c.label);
      assert.equal(d.wpState, 'DIAGNOSING' === c.expectWp ? 'DIAGNOSING' : d.wpState, c.label);
      assert.equal(evidenceOf(h, 'TEST_RESULT').length, 0, c.label);
      assert.equal(evidenceOf(h, 'INDEPENDENT_EVIDENCE').length, 0, c.label);
    }
  });

  test('P: genuine recovery with real failing test, real retest, and real verification', async () => {
    const h = harness();
    writeFileSync(
      join(h.root, 'check-ok.cjs'),
      "const fs=require('node:fs'); if(fs.existsSync('ok.txt')){process.exit(0);} process.exit(7);",
      'utf8'
    );
    const initialFail = await runTest({
      testId: 'initial-fail',
      command: process.execPath,
      args: ['check-ok.cjs'],
      cwd: h.root,
      workspaceRoot: h.root,
      allowedDirs: ['.'],
      timeoutMs: 5000,
    });
    assert.equal(initialFail.status, 'FAILED');
    h.collector.write({
      type: 'TEST_RESULT',
      provenance: 'ar17:test-runner',
      wpId: 'wp-0001',
      body: {
        testId: initialFail.testId,
        status: initialFail.status,
        outcome: 'fail',
        command: initialFail.command,
        args: initialFail.args,
        cwd: initialFail.cwd,
        workspaceRoot: initialFail.workspaceRoot,
        startedAtUnixMs: initialFail.startedAtUnixMs,
        endedAtUnixMs: initialFail.endedAtUnixMs,
        durationMs: initialFail.durationMs,
        exitCode: initialFail.exitCode,
        timedOut: initialFail.timedOut,
        timeoutMs: initialFail.timeoutMs,
        stdout: initialFail.stdout,
        stderr: initialFail.stderr,
        reason: initialFail.reason,
      },
    });

    const rc = new RecoveryController(
      coreArgs(h, { executor: fakeExecutor({ root: h.root, wpId: 'wp-0001' }), maxAttempts: 2 })
    );
    const d = await rc.recover('wp-0001');
    assert.equal(d.status, 'RECOVERED');
    assert.equal(d.wpState, 'VERIFYING');
    assert.equal(d.retest.status, 'PASSED');
    assert.equal(d.verification.every((v) => v.status === 'PASSED'), true);
    assert.equal(fileExists(join(h.root, 'ok.txt')), true);
    const t = evidenceOf(h, 'TEST_RESULT');
    assert.equal(t.filter((e) => e.body.outcome === 'pass').length, 1);
  });
});

describe('recovery failure-context normalization regression', () => {
  test('a { reason } failure context is normalized, recorded, and does not throw', async () => {
    const h = harness();
    const rc = new RecoveryController(
      coreArgs(h, {
        executor: fakeExecutor({ root: h.root, wpId: 'wp-0001' }),
        failure: { reason: 'structural context bug regression' },
      })
    );
    let d = null;
    try {
      d = await rc.recover('wp-0001');
    } catch (err) {
      assert.fail(`recover threw on { reason } failure context: ${err && err.message ? err.message : String(err)}`);
    }
    assert.equal(d.status, 'RECOVERED');
    const failures = evidenceOf(h, 'FAILURE_EVIDENCE');
    const normalized = failures.find((e) => e.provenance === 'ar17:recovery');
    assert.ok(normalized, 'a recovery FAILURE_EVIDENCE record must be created');
    assert.equal(normalized.body.reason, 'failure context recorded by recovery request');
    assert.equal(normalized.body.detail && normalized.body.detail.reason, 'structural context bug regression');
    assert.equal(normalized.body.detail && normalized.body.detail.body, undefined);
    assert.equal(h.collector.list().filter((e) => e.type === 'FAILURE_EVIDENCE').length, 1);
  });
});

describe('recovery request validation and constants', () => {
  const validExecutor = { name: 's', run() {} };
  const validRoot = 'C:/workspace';

  test('validateRecoveryRequest rejects malformed requests', () => {
    assert.equal(validateRecoveryRequest(undefined).length > 0, true);
    assert.equal(validateRecoveryRequest(null).length > 0, true);
    assert.equal(validateRecoveryRequest({}).length > 0, true);
    const probes = [
      { wpId: 'nope', workspaceRoot: validRoot, executor: validExecutor, retest: {}, verification: [] },
      { wpId: 'wp-0001', workspaceRoot: '', executor: validExecutor, retest: { command: 'x', args: [], cwd: validRoot, timeoutMs: 1 }, verification: [{}] },
      { wpId: 'wp-0001', workspaceRoot: validRoot, executor: validExecutor, retest: { command: 'x', args: [], cwd: validRoot, timeoutMs: 1 }, verification: [{ verificationId: 'v', type: 'NOPE' }], maxAttempts: 0 },
    ];
    for (const p of probes) {
      assert.equal(validateRecoveryRequest(p).length > 0, true);
    }
  });

  test('validateRecoveryRequest accepts a well-formed request', () => {
    const retest = { testId: 'retest-wp-0001-0', command: process.execPath, args: [], cwd: validRoot, timeoutMs: 1000 };
    const verification = [{ verificationId: 'v', type: 'FILE_EXISTS', path: 'a.txt' }];
    const req = {
      wpId: 'wp-0001',
      workspaceRoot: validRoot,
      executor: validExecutor,
      retest,
      verification,
      maxAttempts: 3,
    };
    assert.deepEqual(validateRecoveryRequest(req), []);
  });

  test('recovery constants are frozen and complete', () => {
    assert.equal(Object.isFrozen(RECOVERY_STATES), true);
    assert.equal(Object.isFrozen(RECOVERY_STATUSES), true);
    assert.equal(DEFAULT_MAX_ATTEMPTS, 3);
    for (const s of RECOVERY_STATES) assert.equal(typeof s, 'string');
    assert.deepEqual(RECOVERY_STATUSES, ['RECOVERED', 'FAILED', 'BLOCKED', 'REJECTED']);
  });
});