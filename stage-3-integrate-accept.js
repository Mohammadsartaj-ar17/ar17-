#!/usr/bin/env node
// Stage 3: judge the project that stages 1 and 2 left behind.
//
// Nothing is implemented here. The workers already wrote every line of src/.
// This stage only asks AR17's own Integration Gate and Acceptance Engine whether
// the finished project is acceptable, using AR17's own controlled test runner
// and verification engine for every command it runs.

import { join } from 'node:path';
import { writeFileSync, readFileSync } from 'node:fs';
import { Ar17Controller } from '../../src/controller.js';
import { runControlledCommand } from '../../src/exec/controlled-executor.js';
import {
  REQUIRES,
  WP_A,
  integrationProbes,
  integrationTestCommand,
  regressionTestCommand,
  testCommandFor,
  verificationFor,
  listProjectFiles,
  writeResult,
  note,
  usablePassEvidence,
  assertEveryPackageVerifiable,
} from './lib/proof-kit.js';

const argv = process.argv.slice(2);
const argOf = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : null;
};
const root = argOf('root');
const out = argOf('out');
if (!root) {
  process.stderr.write('usage: node stage-3-integrate-accept.js --root <workspace> [--out <file>]\n');
  process.exit(2);
}

const result = {
  stage: '3-integrate-accept',
  root,
  startedAt: new Date().toISOString(),
  ok: false,
};

const stateOf = (c, wpId) => {
  const wp = c.wpm.get(wpId);
  return wp ? wp.state : null;
};

const c = new Ar17Controller(root);
c.open();
result.opened = { wasDirty: c.cm.wasDirty === true };
result.statesOnEntry = REQUIRES.reduce((acc, id) => ({ ...acc, [id]: stateOf(c, id) }), {});

try {
  for (const id of REQUIRES) {
    if (stateOf(c, id) !== 'PASSED') {
      throw new Error(`${id} is ${stateOf(c, id)} on entry to stage 3; the gate would only be judging a broken project`);
    }
  }

  // ---- what the ledger thinks of its own evidence, before anything is judged ----
  // Every package is bound to the files it owns, so a package that never touched
  // another package's files must still be CURRENT here.
  // Historical STALE records from stage 2 are expected on entry; what must hold
  // is that every PASSED package still has a live verdict the gate may rely on,
  // and that no current verdict is stale.
  const onEntry = c.evidenceFreshness();
  result.freshnessOnEntry = {
    counts: onEntry.counts,
    staleHistoryExplained: onEntry.records
      .filter((r) => r.state === 'STALE')
      .map((r) => ({ id: r.id, type: r.type, wpId: r.wpId, scopePaths: r.scopePaths })),
    perWorkPackage: REQUIRES.reduce((acc, id) => ({ ...acc, [id]: c.evidenceFreshness(id).counts }), {}),
  };
  note('evidence freshness on entry to stage 3', result.freshnessOnEntry.counts);
  result.verifiableOnEntry = assertEveryPackageVerifiable(c, REQUIRES, 'entry to stage 3');
  note('usable independent evidence per package on entry', result.verifiableOnEntry);
  // INVALID is not asserted to be zero: a worker claim is INVALID by
  // construction, because a claim is never usable as independent evidence. The
  // ledger keeping those records classified as such is the intended result.
  // What matters is that no package relies on one, which the check above proves
  // by requiring a usable independent verdict from the verification engine.

  // ---- the frozen Integration Gate, exercised for real ----
  const probes = integrationProbes(root);
  const integration = await c.runIntegrationGate({ requires: [...REQUIRES], probes });
  result.integration = {
    integrationId: integration.integrationId,
    status: integration.status,
    state: integration.state,
    attempt: integration.attempt,
    integrationEvidenceId: integration.integrationEvidenceId,
    requiredOutputs: integration.requiredOutputs,
    checks: Array.isArray(integration.checks)
      ? integration.checks.map((k) => ({
          checkId: k.checkId || k.probeId || null,
          type: k.type || null,
          status: k.status,
          exitCode: k.exitCode === undefined ? null : k.exitCode,
          reason: k.reason,
        }))
      : [],
    evidenceIds: Array.isArray(integration.evidenceIds) ? integration.evidenceIds : [],
  };
  note('integration gate finished', {
    status: integration.status,
    state: integration.state,
    checks: result.integration.checks.length,
    evidence: result.integration.evidenceIds.length,
  });
  if (integration.status !== 'INTEGRATED' && integration.state !== 'INTEGRATED') {
    throw new Error(`the integration gate did not integrate: ${integration.status}/${integration.state} ${integration.reason || ''}`);
  }

  // ---- independent re-runs through AR17's own process boundary ----
  // The gate already ran these commands as probes. They are run again here, by
  // the same controlled executor, so the recorded result does not rest on a
  // single execution. These are project-level checks: no work package is moved,
  // because every package is already PASSED and PASSED is terminal.
  const rerun = async (label, command) => {
    const execution = await runControlledCommand({
      command: command.command,
      args: command.args,
      cwd: root,
      workspaceRoot: root,
      allowedDirs: ['.'],
      timeoutMs: 120000,
      metadata: { executor: 'ar17-proof-independent-rerun', suite: label },
    });
    const evidence = c.collector.write({
      type: 'COMMAND_RESULT',
      provenance: 'ar17:proof-independent-rerun',
      wpId: null,
      body: {
        suite: label,
        command: execution.command,
        args: execution.args,
        cwd: execution.cwd,
        exitCode: execution.exitCode,
        outcome: execution.outcome,
        timedOut: execution.timedOut,
        durationMs: execution.durationMs,
        stdout: execution.stdout,
        stderr: execution.stderr,
      },
    });
    return {
      status: execution.exitCode === 0 ? 'PASSED' : 'FAILED',
      exitCode: execution.exitCode,
      outcome: execution.outcome,
      evidenceId: evidence.id,
      stdoutTail: String(execution.stdout || '').slice(-1200),
    };
  };

  const integrationRun = await rerun('integration', integrationTestCommand());
  result.independentIntegrationTest = integrationRun;
  note('integration suite re-run', { status: integrationRun.status });
  if (integrationRun.status !== 'PASSED') {
    throw new Error(`the integration suite did not pass on re-run: ${integrationRun.status} (exit ${integrationRun.exitCode})`);
  }

  const regressionRun = await rerun('regression', regressionTestCommand());
  result.independentRegressionTest = regressionRun;
  note('regression suite re-run', { status: regressionRun.status });
  if (regressionRun.status !== 'PASSED') {
    throw new Error(`the regression suite did not pass: ${regressionRun.status} (exit ${regressionRun.exitCode})`);
  }

  // ---- the honest staleness loop, exercised on the real finished project ----
  // A behaviour-preserving comment is appended to the one file wp-0001 owns.
  // Nothing in the project is broken and every probe would still pass, so this
  // is exactly the case that used to be impossible to reason about: the
  // package's own code changed, so its own verdict no longer describes it.
  const domainPath = join(root, 'src', 'domain', 'ledger.js');
  const domainBefore = readFileSync(domainPath, 'utf8');
  writeFileSync(domainPath, `${domainBefore}\n// touched after integration; behaviour unchanged\n`, 'utf8');

  const afterTouch = c.evidenceFreshness();
  const wpAStale = c.evidenceFreshness(WP_A);
  result.stalenessLoop = {
    touchedFile: 'src/domain/ledger.js',
    touchedBy: WP_A,
    behaviourChanged: false,
    countsAfterTouch: afterTouch.counts,
    wpA: wpAStale.counts,
    untouchedPackages: REQUIRES.filter((id) => id !== WP_A).reduce(
      (acc, id) => ({ ...acc, [id]: c.evidenceFreshness(id).counts }),
      {}
    ),
  };
  note('evidence after touching one package\'s own file', result.stalenessLoop.countsAfterTouch);
  if (wpAStale.counts.STALE === 0) {
    throw new Error(`editing ${WP_A}'s own file did not make its evidence stale`);
  }
  // Untouched packages must keep a live verdict. Their *history* may still hold
  // stale records from stage 2's defect/repair cycle, which is correct and
  // append-only, so the assertion is about the verdict the gate would rely on.
  const untouchedVerifiability = {};
  for (const id of REQUIRES.filter((x) => x !== WP_A)) {
    const usable = usablePassEvidence(c, id);
    untouchedVerifiability[id] = { usableIndependentEvidence: usable.map((r) => r.id), counts: c.evidenceFreshness(id).counts };
    if (usable.length === 0) {
      throw new Error(
        `${id} lost its usable independent evidence because a different package's file changed: ${JSON.stringify(c.evidenceFreshness(id).counts)}`
      );
    }
  }
  result.stalenessLoop.untouchedPackagesVerifiable = true;
  result.stalenessLoop.untouchedPackageVerifiability = untouchedVerifiability;
  note('untouched packages kept a usable verdict', untouchedVerifiability);

  // The gate must refuse to integrate on the stale package verdict, even though
  // every probe would still pass.
  const blockedGate = await c.runIntegrationGate({ requires: [...REQUIRES], probes });
  result.stalenessLoop.gateWhileStale = {
    status: blockedGate.status,
    state: blockedGate.state,
    independentEvidenceId: blockedGate.integrationEvidenceId || null,
    reason: blockedGate.reason,
  };
  note('gate refused to integrate on stale evidence', {
    status: blockedGate.status,
    reason: blockedGate.reason,
  });
  if (blockedGate.status === 'INTEGRATED' || blockedGate.state === 'INTEGRATED') {
    throw new Error('the integration gate integrated on stale package evidence');
  }
  if (!/re-verification is required|no longer usable/.test(blockedGate.reason || '')) {
    throw new Error(`the gate blocked for an unrecognised reason: ${blockedGate.reason}`);
  }

  // ---- the explicit re-verification path, on the real project ----
  // A real controlled test and a real verification engine run again. A worker
  // claim cannot stand in for either. PASSED is terminal, so this path is the
  // only way a passed package can be re-observed, and it does not move it.
  const reverified = await c.reverifyWorkPackage(WP_A, {
    test: testCommandFor(WP_A, root, { testId: 'tasklog-reverify-wp-0001' }),
    verification: await verificationFor(WP_A, root),
  });
  result.stalenessLoop.reverification = {
    outcome: reverified.outcome,
    state: reverified.state,
    testStatus: reverified.test.status,
    testExitCode: reverified.test.exitCode,
    verifications: reverified.results.map((v) => ({ verificationId: v.verificationId, status: v.status })),
    independentEvidenceId: reverified.independentEvidenceId,
    before: reverified.before.counts,
    after: reverified.after.counts,
  };
  note('re-verification of the touched package', {
    outcome: reverified.outcome,
    test: reverified.test.status,
  });
  if (reverified.outcome !== 'REFRESHED') {
    throw new Error(`re-verification did not refresh the stale package: ${reverified.outcome}`);
  }
  if (reverified.test.status !== 'PASSED') {
    throw new Error(`the re-verification test did not pass: ${reverified.test.status}`);
  }
  if (reverified.state !== 'PASSED') {
    throw new Error(`re-verification moved a PASSED package to ${reverified.state}; re-observation is not new work`);
  }
  // Append-only means the pre-touch records stay STALE forever; that is the
  // history, not a defect. The requirement is a live verdict at the new scope.
  if (usablePassEvidence(c, WP_A).length === 0) {
    throw new Error(
      `the re-verified package still has no usable independent evidence: ${JSON.stringify(c.evidenceFreshness(WP_A).counts)}`
    );
  }

  // Re-running the same re-verification must be a no-op, not a second verdict.
  const reverifiedAgain = await c.reverifyWorkPackage(WP_A, {
    test: testCommandFor(WP_A, root, { testId: 'tasklog-reverify-wp-0001-again' }),
    verification: await verificationFor(WP_A, root),
  });
  result.stalenessLoop.reverificationIdempotent = {
    outcome: reverifiedAgain.outcome,
    sameEvidenceId: reverifiedAgain.independentEvidenceId === reverified.independentEvidenceId,
  };
  if (reverifiedAgain.outcome !== 'ALREADY_CURRENT' || !result.stalenessLoop.reverificationIdempotent.sameEvidenceId) {
    throw new Error('re-verification was not idempotent on an unchanged scope');
  }

  // The gate integrates again, on refreshed evidence.
  const regated = await c.runIntegrationGate({ requires: [...REQUIRES], probes });
  result.stalenessLoop.gateAfterRefresh = {
    status: regated.status,
    state: regated.state,
    independentEvidenceId: regated.integrationEvidenceId || null,
    attempt: regated.attempt,
  };
  note('gate integrated again after refresh', { status: regated.status, attempt: regated.attempt });
  if (regated.status !== 'INTEGRATED' && regated.state !== 'INTEGRATED') {
    throw new Error(`the gate did not integrate after re-verification: ${regated.status} ${regated.reason || ''}`);
  }
  result.integration = {
    ...result.integration,
    afterRefresh: result.stalenessLoop.gateAfterRefresh,
  };

  // ---- acceptance, which observes and never executes ----
  const acceptance = c.evaluateAcceptance({ scope: 'project', requires: [...REQUIRES] });
  result.acceptance = {
    acceptanceId: acceptance.acceptanceId,
    outcome: acceptance.outcome,
    evidenceId: acceptance.evidenceId,
    findings: Array.isArray(acceptance.findings)
      ? acceptance.findings.map((f) => ({ findingId: f.findingId, gate: f.gate, status: f.status, reason: f.reason }))
      : [],
  };
  note('acceptance finished', { outcome: acceptance.outcome, findings: result.acceptance.findings.length });
  // ACCEPTANCE_OUTCOMES is PASS | FAIL | BLOCKED | HUMAN_ACCEPTANCE_REQUIRED,
  // so the accepted outcome is PASS, not the string "ACCEPTED".
  if (acceptance.outcome !== 'PASS') {
    throw new Error(`acceptance did not pass the project: ${acceptance.outcome} ${acceptance.reason || ''}`);
  }
  const blocking = result.acceptance.findings.filter(
    (f) => f.status === 'FAILED' || f.status === 'BLOCKED' || f.status === 'REJECTED'
  );
  if (blocking.length > 0) {
    throw new Error(`acceptance passed with ${blocking.length} non-passing finding(s): ${JSON.stringify(blocking)}`);
  }

  // ---- durable final state ----
  const finalFreshness = c.evidenceFreshness();
  const checkpoint = c.createCheckpoint({ reason: 'proof-final' });
  result.finalCheckpoint = {
    evidenceId: checkpoint.evidenceId,
    seq: checkpoint.record.seq,
    freshness: checkpoint.record.evidence.freshness || null,
  };
  // Final state: every package PASSED with a live verdict, nothing unusable
  // being relied upon. Append-only stale history is expected and reported.
  result.freshnessFinal = {
    counts: finalFreshness.counts,
    total: finalFreshness.total,
    staleHistoryExplained: finalFreshness.records
      .filter((r) => r.state === 'STALE')
      .map((r) => ({ id: r.id, type: r.type, wpId: r.wpId, scopePaths: r.scopePaths })),
    invalidRecords: finalFreshness.records
      .filter((r) => r.state === 'INVALID')
      .map((r) => ({ id: r.id, type: r.type, wpId: r.wpId, provenance: r.provenance, reason: r.reason })),
  };
  note('evidence freshness at the end of stage 3', result.freshnessFinal.counts);
  result.verifiableFinal = assertEveryPackageVerifiable(c, REQUIRES, 'end of stage 3');
  note('usable independent evidence per package at the end', result.verifiableFinal);
  for (const [id, info] of Object.entries(result.verifiableFinal)) {
    if (info.state !== 'PASSED') {
      throw new Error(`${id} ended the proof in ${info.state}, expected PASSED`);
    }
  }
  result.finalStates = REQUIRES.reduce((acc, id) => ({ ...acc, [id]: stateOf(c, id) }), {});
  result.projectFiles = listProjectFiles(root);
  result.evidenceCount = c.collector.count ? c.collector.count() : null;
  c.close();
  result.ok = true;
  writeResult(out, result);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(0);
} catch (err) {
  result.error = String((err && err.stack) || err);
  result.ok = false;
  try {
    result.finalStatesOnError = REQUIRES.reduce((acc, id) => ({ ...acc, [id]: stateOf(c, id) }), {});
  } catch {
    // the controller may not be usable; the recorded states above still stand
  }
  writeResult(out, result);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(1);
}
