// AR17 proof stage 1 — first controller instance.
//
//   project -> blueprint -> master plan -> work packages
//   -> real OpenCode worker for wp-0001
//   -> real controlled test
//   -> real independent verification
//   -> checkpoint
//   -> real OpenCode worker for wp-0002
//   -> controlled interruption (this process dies here, on purpose)
//
// Nothing in this file fabricates a result: every state below is produced by the
// same public AR17 APIs the CLI and the other components use.
import { join } from 'node:path';
import { Ar17Controller } from '../../src/controller.js';
import {
  BLUEPRINT,
  WP_A,
  WP_B,
  createWorkerExecutor,
  installSpecification,
  note,
  testCommandFor,
  verificationFor,
  writeResult,
} from './lib/proof-kit.js';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const root = arg('root');
const out = arg('out');
if (!root) {
  process.stderr.write('stage-1-build: --root <path> is required\n');
  process.exit(2);
}

// Keep the worker's stdout free of ANSI colour so the report JSON stays
// machine-readable. Nothing about the evidence is changed: this is the child's
// environment, and the captured bytes are stored verbatim.
process.env.NO_COLOR = '1';
process.env.CI = '1';

const result = { stage: '1-build', root, startedAt: new Date().toISOString() };

try {
  const spec = installSpecification(root);
  note('specification installed', { files: spec.specFiles });

  const c = new Ar17Controller(root);
  c.initProject({ name: 'TaskLog', kind: 'cli' });
  c.open();

  const blueprint = c.importBlueprint(BLUEPRINT, { sourceName: 'tasklog-blueprint' });
  result.blueprint = {
    specId: blueprint.specId,
    contentHash: blueprint.contentHash,
    workPackages: blueprint.workPackages.map((w) => ({ id: w.id, title: w.title, deps: w.deps, mustCreate: w.scope.mustCreate })),
    acceptanceCriteria: blueprint.acceptanceCriteria,
    constraints: blueprint.constraints,
    evidenceRequirements: blueprint.evidenceRequirements,
  };

  const { plan, dag, order } = c.buildPlan();
  result.plan = {
    schema: plan.schema,
    packages: plan.workPackages.map((w) => w.id),
    deps: plan.deps,
    topoOrder: order,
    dagOk: dag.ok,
  };

  const created = c.createWorkPackages();
  result.workPackagesCreated = created.map((w) => ({ id: w.id, state: w.state, deps: w.deps }));

  // ---- wp-0001: real worker, real test, real verification ----
  c.wpm.makeReady(WP_A, { depsResolved: true });
  c.wpm.assign(WP_A);
  const workerA = createWorkerExecutor({ root, collector: c.collector, wpId: WP_A });
  const dispatchA = await c.dispatchWorkPackage(WP_A, workerA, { instructionId: `proof-wp1-${Date.now()}` });
  result.wp0001 = { dispatch: dispatchA, stateAfterDispatch: c.wpm.get(WP_A).state };
  note('wp-0001 dispatched', { outcome: dispatchA.outcome, state: dispatchA.state });

  if (dispatchA.outcome !== 'completed') {
    throw new Error(`the real worker did not complete wp-0001: ${dispatchA.outcome} ${dispatchA.reason || ''}`);
  }

  const testA = await c.runControlledTest(WP_A, testCommandFor(WP_A, root));
  result.wp0001.test = {
    status: testA.test.status,
    exitCode: testA.test.exitCode,
    evidenceId: testA.evidenceId,
    state: testA.state,
    stdoutTail: String(testA.test.stdout || '').slice(-1200),
    stderrTail: String(testA.test.stderr || '').slice(-600),
  };
  note('wp-0001 tested', { status: testA.test.status, state: testA.state });

  if (testA.test.status !== 'PASSED') {
    throw new Error(`wp-0001 controlled test did not pass: ${testA.test.status}`);
  }

  const verifyA = c.verify(WP_A, await verificationFor(WP_A, root));
  result.wp0001.verification = {
    state: verifyA.state,
    independentEvidenceId: verifyA.independentEvidenceId,
    results: verifyA.results.map((r) => ({ verificationId: r.verificationId, type: r.type, status: r.status, reason: r.reason })),
  };
  note('wp-0001 verified', { state: verifyA.state });
  if (verifyA.state !== 'PASSED') {
    throw new Error(`wp-0001 verification did not pass: ${verifyA.state}`);
  }

  const checkpoint = c.createCheckpoint({ reason: 'proof-after-wp-0001' });
  result.checkpoint = {
    evidenceId: checkpoint.evidenceId,
    seq: checkpoint.record.seq,
    checkpointHash: checkpoint.record.checkpointHash,
    snapshotFingerprint: checkpoint.record.snapshotFingerprint,
    workPackages: checkpoint.record.workPackages,
    evidenceByType: checkpoint.record.evidence.byType,
  };

  // ---- wp-0002: real worker, then a controlled interruption ----
  c.wpm.makeReady(WP_B, { depsResolved: true });
  c.wpm.assign(WP_B);
  const workerB = createWorkerExecutor({ root, collector: c.collector, wpId: WP_B });
  const dispatchB = await c.dispatchWorkPackage(WP_B, workerB, { instructionId: `proof-wp2-${Date.now()}` });
  result.wp0002 = { dispatch: dispatchB, stateAfterDispatch: c.wpm.get(WP_B).state };
  note('wp-0002 dispatched', { outcome: dispatchB.outcome, state: dispatchB.state });

  if (dispatchB.outcome !== 'completed') {
    throw new Error(`the real worker did not complete wp-0002: ${dispatchB.outcome} ${dispatchB.reason || ''}`);
  }

  // The worker finished and its files exist, but the test phase has not produced
  // any result yet. This process now dies here on purpose: the machine "went
  // away" between "tests started" and "test result recorded". The durable state
  // must come back as in-flight work with no evidence, never as success.
  c.wpm.testsStarted(WP_B);
  result.interruption = {
    planned: true,
    stateAtInterruption: c.wpm.get(WP_B).state,
    wp0001: c.wpm.get(WP_A).state,
    dirtyFlagPresent: c.cm.isDirty(),
    exitCode: 97,
  };
  note('interrupting stage 1 on purpose', result.interruption);
  writeResult(out, result);
  process.stdout.write(`${JSON.stringify({ interrupted: true, result })}\n`);
  process.exit(97);
} catch (err) {
  result.error = String((err && err.stack) || err);
  writeResult(out, result);
  process.stdout.write(`${JSON.stringify({ interrupted: false, result })}\n`);
  process.exit(1);
}
