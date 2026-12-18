// AR17 proof stage 2 — a second controller instance.
//
// The previous process was killed on purpose with wp-0002 in TESTING. This stage
// is a completely new Node process. It does not inherit anything from stage 1: it
// opens the durable state, reconciles the in-flight work package, finishes the
// interrupted test, then causes a REAL failure and lets AR17's own recovery path
// diagnose and repair it.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Ar17Controller } from '../../src/controller.js';
import {
  REQUIRES,
  WP_A,
  WP_B,
  WP_C,
  createWorkerExecutor,
  note,
  testCommandFor,
  verificationFor,
  writeResult,
  assertEveryPackageVerifiable,
} from './lib/proof-kit.js';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const root = arg('root');
const out = arg('out');
if (!root) {
  process.stderr.write('stage-2-resume-recover: --root <path> is required\n');
  process.exit(2);
}

process.env.NO_COLOR = '1';
process.env.CI = '1';

const result = { stage: '2-resume-recover', root, startedAt: new Date().toISOString() };

function stateOf(controller, wpId) {
  return controller.wpm.get(wpId).state;
}

// A brand new process over the durable state left behind by the killed stage 1.
const c = new Ar17Controller(root);
c.open();
result.opened = { wasDirty: c.cm.wasDirty === true };

try {
  // ---- resume over the durable state left by the killed process ----
  const analysis = c.resumeState();
  result.resumeAnalysis = {
    decision: analysis.decision,
    condition: analysis.condition,
    previousCleanExit: analysis.previousCleanExit,
    dirtyInterrupted: analysis.dirtyInterrupted,
    lastDurableEventSeq: analysis.lastDurableEventSeq,
    affectedWorkPackages: analysis.affectedWorkPackages,
    resumableWork: analysis.resumableWork,
    reconciliationRequired: analysis.reconciliationRequired,
    checkpoint: analysis.checkpoint,
  };
  note('resume analysis', result.resumeAnalysis);
  if (analysis.dirtyInterrupted !== true) {
    throw new Error('stage 2 did not observe a dirty interrupted exit, so this is not a real resume');
  }
  if (!analysis.affectedWorkPackages.includes(WP_B)) {
    throw new Error(`resume did not identify ${WP_B} as affected: ${JSON.stringify(analysis.affectedWorkPackages)}`);
  }

  // The interrupted work package is in flight with no test result. AR17 must not
  // guess that it succeeded: this is an explicit reconciliation, recorded as
  // evidence, and whatever transition it reports is what the stage proceeds on.
  const reconciled = c.reconcileWorkPackage(WP_B, { outcome: 'crashed_unknown' });
  result.reconcile = {
    wpId: reconciled.wpId,
    accepted: reconciled.accepted,
    originalState: reconciled.originalState,
    toState: reconciled.toState,
    resumable: reconciled.resumable,
    transition: reconciled.transition,
    reconciled: reconciled.reconciled,
    evidenceId: reconciled.evidenceId,
    reason: reconciled.reason,
  };
  note('reconciled the interrupted work package', result.reconcile);

  // Reconciliation must converge. A package that was interrupted mid-step is
  // rewound to the state before that step, because the durable outcome of the
  // interrupted step is unknown. Assert it genuinely left the in-flight state
  // and no longer demands reconciliation, rather than being stuck.
  if (reconciled.originalState !== 'TESTING') {
    throw new Error(`expected the interruption to be observed in TESTING, found ${reconciled.originalState}`);
  }
  if (reconciled.reconciled !== true) {
    throw new Error(`reconciliation did not settle ${WP_B}: ${reconciled.reason}`);
  }
  const afterReconcile = c.resumeState();
  if (afterReconcile.reconciliationRequired.some((w) => w.id === WP_B)) {
    throw new Error(
      `${WP_B} still demands reconciliation after being reconciled: ` +
        JSON.stringify(afterReconcile.reconciliationRequired)
    );
  }
  result.reconcile.converged = true;
  result.reconcile.reconciliationStillRequired = false;

  // The interrupted test produced no result, so it is re-run from the rewound
  // state rather than assumed. This is a real re-entry into TESTING.
  c.wpm.testsStarted(WP_B);
  result.reconcile.retestReentry = {
    from: reconciled.toState,
    to: stateOf(c, WP_B),
    discardedOutcome: true,
    note: 'the interrupted test had no durable result, so AR17 re-ran it instead of assuming it passed',
  };
  note('re-entered TESTING for the discarded test', result.reconcile.retestReentry);
  if (stateOf(c, WP_B) !== 'TESTING') {
    throw new Error(`expected ${WP_B} to be re-entered into TESTING, found ${stateOf(c, WP_B)}`);
  }

  const resumed = c.resume({ reconcileInFlight: false });
  result.resume = {
    resumeId: resumed.resumeId,
    decision: resumed.decision,
    condition: resumed.condition,
    dirtyInterrupted: resumed.dirtyInterrupted,
    affectedWorkPackages: resumed.affectedWorkPackages,
    reconciliationRequired: resumed.reconciliationRequired,
  };
  note('resume completed', result.resume);
  result.stateAfterResume = REQUIRES.reduce((acc, id) => ({ ...acc, [id]: stateOf(c, id) }), {});

  // ---- a real failure, disclosed, inside the window where a test may run ----
  // PASSED is terminal in AR17's state machine, so a package is never re-tested
  // after it has passed. The defect is injected while the resumed work package is
  // still in TESTING, which is exactly the window a real regression appears in,
  // and the test then fails for real.
  if (stateOf(c, WP_B) !== 'TESTING') {
    throw new Error(`expected ${WP_B} to be in TESTING before the defect, found ${stateOf(c, WP_B)}`);
  }
  const servicePath = join(root, 'src', 'service', 'task-service.js');
  const before = readFileSync(servicePath, 'utf8');
  const defect = 'summary(): totalMinutes is computed over completed entries only instead of every entry';
  // The worker decides how to call the domain (it has used both a bare
  // totalMinutes(...) and domain.totalMinutes(...)), so the defect is expressed
  // against the call it really made: the unfiltered total gains a done filter,
  // which is exactly the regression the service tests are written to catch.
  const totalLine = before
    .split('\n')
    .find((line) => /(^|[^\w])totalMinutes\s*:/.test(line) && !/completedMinutes\s*:/.test(line));
  if (!totalLine) {
    throw new Error('the deliberate defect could not be applied: no totalMinutes property in summary()');
  }
  if (totalLine.includes('{ done: true }')) {
    throw new Error('the deliberate defect could not be applied: the totalMinutes call is already filtered');
  }
  const defectLine = totalLine.replace(
    /^(.*?totalMinutes\s*:\s*[\w.$]+\()([^)]*)(\).*)$/,
    (match, head, args, tail) => `${head}${args.trim() ? `${args}, ` : ''}{ done: true }${tail}`
  );
  if (defectLine === totalLine || !defectLine.includes('{ done: true }')) {
    throw new Error(`the deliberate defect could not be applied to: ${totalLine.trim()}`);
  }
  const broken = before.replace(totalLine, defectLine);
  if (broken === before) {
    throw new Error('the deliberate defect could not be applied: the totalMinutes line was not replaced');
  }
  writeFileSync(servicePath, broken, 'utf8');
  const defectEvidence = c.collector.write({
    type: 'FAILURE_EVIDENCE',
    provenance: 'ar17:proof-controlled-defect',
    wpId: WP_B,
    body: {
      disclosed: true,
      kind: 'controlled-regression',
      description: defect,
      path: 'src/service/task-service.js',
      beforeSha256: sha256(before),
      afterSha256: sha256(broken),
      note:
        'AR17 injected this defect on purpose while wp-0002 was in TESTING, to exercise the ' +
        'real failure, recovery and retest path. It is not a worker error.',
    },
  });
  result.defect = { evidenceId: defectEvidence.id, description: defect, injectedAt: 'TESTING' };
  note('deliberate defect injected', result.defect);

  // ---- the real failing test ----
  const failing = await c.runControlledTest(WP_B, testCommandFor(WP_B, root));
  result.failingTest = {
    status: failing.test.status,
    exitCode: failing.test.exitCode,
    evidenceId: failing.evidenceId,
    state: failing.state,
    stdoutTail: String(failing.test.stdout || '').slice(-1500),
    stderrTail: String(failing.test.stderr || '').slice(-600),
  };
  note('real test failed as designed', { status: failing.test.status, state: failing.state });
  if (failing.test.status === 'PASSED') {
    throw new Error('the injected defect did not produce a real failure; the proof would be meaningless');
  }
  if (stateOf(c, WP_B) !== 'FAILED') {
    throw new Error(`expected ${WP_B} to be FAILED after a real failing test, found ${stateOf(c, WP_B)}`);
  }

  // ---- real recovery, through AR17's own RecoveryController ----
  // The controller drives the worker through diagnose -> fix -> retest -> verify.
  // The retest is AR17's own controlled test runner and the verification is
  // AR17's own verification engine, so the loop can only end in a pass if the
  // workspace really passes after the repair.
  const worker = createWorkerExecutor({ root, collector: c.collector, wpId: WP_B });
  const retestRequest = testCommandFor(WP_B, root, { testId: 'tasklog-retest-wp-0002' });
  const verificationRequests = await verificationFor(WP_B, root);
  const recovery = await c.recoverWorkPackage(WP_B, {
    executor: worker,
    failure: {
      failureId: defectEvidence.id,
      description: defect,
      testEvidenceId: failing.evidenceId,
      wpId: WP_B,
    },
    retest: retestRequest,
    verification: verificationRequests,
    maxAttempts: 2,
  });
  result.recovery = {
    status: recovery.status,
    finalState: recovery.finalState,
    wpState: recovery.wpState,
    attempts: recovery.attempts,
    reason: recovery.reason,
    failureId: recovery.failureId,
    evidenceIds: recovery.evidenceIds,
    testEvidenceIds: recovery.testEvidenceIds,
    verificationEvidenceIds: recovery.verificationEvidenceIds,
    claimIds: recovery.claimIds,
    retest: recovery.retest ? { status: recovery.retest.status, exitCode: recovery.retest.exitCode } : null,
    verification: recovery.verification
      ? (Array.isArray(recovery.verification)
          ? recovery.verification.map((v) => ({ verificationId: v.verificationId, status: v.status }))
          : { state: recovery.verification.state })
      : null,
  };
  note('recovery finished', { status: recovery.status, finalState: recovery.finalState, attempts: recovery.attempts });
  if (recovery.status !== 'RECOVERED' && recovery.finalState !== 'RECOVERED') {
    throw new Error(`recovery did not complete: ${recovery.status}/${recovery.finalState} ${recovery.reason || ''}`);
  }

  // Recovery ends at VERIFYING with independent evidence already written; the
  // caller finalises the state through the ordinary verification path, exactly as
  // a normally tested work package does.
  const finalizeB = c.verify(WP_B, verificationRequests);
  result.recovery.finalVerification = {
    state: finalizeB.state,
    independentEvidenceId: finalizeB.independentEvidenceId,
  };
  if (finalizeB.state !== 'PASSED') {
    throw new Error(`wp-0002 was not finalised to PASSED after recovery: ${finalizeB.state}`);
  }

  // A real repair means the file is no longer the defective one. Byte-identical
  // restoration of the pre-defect file is a perfectly good outcome and is
  // reported, not required.
  const after = readFileSync(servicePath, 'utf8');
  result.serviceRestored = {
    digestBeforeDefect: sha256(before),
    digestOfDefect: sha256(broken),
    digestAfterRecovery: sha256(after),
    defectStillPresent: after === broken,
    identicalToPreDefect: after === before,
  };
  note('service state after recovery', result.serviceRestored);
  if (result.serviceRestored.defectStillPresent) {
    throw new Error('the service is still byte-identical to the defective version after recovery');
  }

  // ---- hand wp-0003 to the real worker ----
  c.wpm.makeReady(WP_C, { depsResolved: true });
  c.wpm.assign(WP_C);
  const workerC = createWorkerExecutor({ root, collector: c.collector, wpId: WP_C });
  const dispatchC = await c.dispatchWorkPackage(WP_C, workerC, { instructionId: `proof-wp3-${Date.now()}` });
  result.wp0003 = { dispatch: dispatchC, stateAfterDispatch: stateOf(c, WP_C) };
  note('wp-0003 dispatched', { outcome: dispatchC.outcome, state: dispatchC.state });
  if (dispatchC.outcome !== 'completed') {
    throw new Error(`the real worker did not complete wp-0003: ${dispatchC.outcome} ${dispatchC.reason || ''}`);
  }

  const testC = await c.runControlledTest(WP_C, testCommandFor(WP_C, root));
  result.wp0003.test = {
    status: testC.test.status,
    exitCode: testC.test.exitCode,
    evidenceId: testC.evidenceId,
    stdoutTail: String(testC.test.stdout || '').slice(-900),
  };
  if (testC.test.status !== 'PASSED') {
    throw new Error(`wp-0003 controlled test did not pass: ${testC.test.status}`);
  }
  const verifyC = c.verify(WP_C, await verificationFor(WP_C, root));
  result.wp0003.verification = { state: verifyC.state, independentEvidenceId: verifyC.independentEvidenceId };
  if (verifyC.state !== 'PASSED') {
    throw new Error(`wp-0003 verification did not pass: ${verifyC.state}`);
  }

  const checkpoint = c.createCheckpoint({ reason: 'proof-after-recovery' });
  result.checkpoint = {
    evidenceId: checkpoint.evidenceId,
    seq: checkpoint.record.seq,
    freshness: checkpoint.record.evidence.freshness || null,
  };

  // The evidence ledger's own classification of itself, as observed at the end
  // of this stage. Each package is bound to the files it owns, so building a
  // later package must not invalidate an earlier package's verdict.
  //
  // Stale *history* is expected and correct here: stage 1 observed wp-0002's
  // service file before AR17 injected the defect and the worker repaired it, so
  // those records describe code that no longer exists. What must hold is that
  // every PASSED package still has a live verdict a gate may rely on.
  const freshness = c.evidenceFreshness();
  result.freshness = {
    counts: freshness.counts,
    total: freshness.total,
    perWorkPackage: REQUIRES.reduce((acc, id) => ({ ...acc, [id]: c.evidenceFreshness(id).counts }), {}),
    staleHistoryExplained: freshness.records
      .filter((r) => r.state === 'STALE')
      .map((r) => ({ id: r.id, type: r.type, wpId: r.wpId, scopePaths: r.scopePaths })),
  };
  note('evidence freshness at the end of stage 2', result.freshness.counts);
  result.verifiable = assertEveryPackageVerifiable(c, REQUIRES, 'end of stage 2');
  note('usable independent evidence per package', result.verifiable);

  result.finalStates = REQUIRES.reduce((acc, id) => ({ ...acc, [id]: stateOf(c, id) }), {});
  result.ok = true;
  c.close();
  writeResult(out, result);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(0);
} catch (err) {
  result.error = String((err && err.stack) || err);
  result.ok = false;
  writeResult(out, result);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(1);
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}
